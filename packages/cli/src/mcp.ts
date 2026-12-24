import { spawn } from 'node:child_process'
import {
  createHttpMcpTransport,
  createMcpResourceTools,
  createMcpToolBridge,
  createStdioMcpTransport,
  ensureMcpOAuthAccess,
  McpTimeoutError,
  loadMcpOAuthTokens,
  loadMcpTools,
  ravenclawHome,
  refreshMcpOAuth,
  type McpElicitFn,
  type McpServerConfig,
  type McpToolBridge,
  type McpToolBridgeOpts,
  type Tool,
} from '@ravenclaw/core'
import { McpServerGoneError, quoteForeignText, watchMcpProcess } from './mcp-process'
import { createMcpReaper, type McpReaper } from './mcp-reaper'

interface McpChildOutput {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  on(event: 'end' | 'error', listener: () => void): unknown
  off?(event: 'data', listener: (chunk: Buffer | string) => void): unknown
}

export interface McpChild {
  stdin: {
    write(chunk: string | Uint8Array): unknown
    end?: () => void
    on?(event: 'error', listener: (error: Error) => void): unknown
  } | null
  stdout: McpChildOutput | null
  stderr?: McpChildOutput | null
  kill?: (signal?: NodeJS.Signals) => boolean
  pid?: number
  on?(event: 'error' | 'exit' | 'close', listener: (...args: unknown[]) => void): unknown
  off?(event: 'error' | 'exit' | 'close', listener: (...args: unknown[]) => void): unknown
}

export type McpSpawnFn = (
  command: string,
  args: readonly string[],
  options: { stdio: ['pipe', 'pipe', 'pipe']; env: NodeJS.ProcessEnv; detached?: boolean },
) => McpChild

export interface McpTimeouts {
  /** `initialize`; 30 s by default. */
  initializeMs?: number
  /** `tools/list`, all pages; 30 s by default. */
  listToolsMs?: number
  /** Wait after SIGTERM before SIGKILL. */
  stopMs?: number
}

export interface McpLoadOptions {
  spawn?: McpSpawnFn
  elicit?: McpElicitFn
  reaper?: McpReaper
  timeouts?: McpTimeouts
}

/** What every connection attempt of one pool shares. */
interface McpConnectContext {
  spawnFn: McpSpawnFn
  elicit?: McpElicitFn
  reaper: McpReaper
  timeouts: McpTimeouts
  /** Aborted when the pool closes, so a server that is still connecting is ended. */
  closing: AbortSignal
}

export interface McpLoadError {
  name: string
  message: string
}

export type McpSlotState = 'connecting' | 'ready' | 'dead'

export interface McpServerSlot {
  name: string
  state: McpSlotState
}

export interface LoadedMcpTools {
  tools: Tool[]
  close: () => Promise<void>
  bridge?: McpToolBridge
  errors: McpLoadError[]
  refresh: () => Promise<Tool[]>
  slots: () => McpServerSlot[]
}

interface InternalMcpSlot {
  server: McpServerConfig
  state: McpSlotState
  tools: Tool[]
  bridge?: McpToolBridge
  close?: () => Promise<void>
  error?: string
  /** The last attempt ran into a startup timeout: refresh retries, but does not wait for it. */
  timedOut?: boolean
  inflight?: Promise<void>
}

const defaultSpawn = spawn as unknown as McpSpawnFn

export function spawnMcpServer(
  server: Pick<McpServerConfig, 'command' | 'args' | 'env'>,
  spawnFn: McpSpawnFn = defaultSpawn,
): McpChild {
  if (!server.command) throw new Error('mcp stdio missing command')
  return spawnFn(server.command, server.args ?? [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
    env: { ...process.env, ...server.env },
  })
}

const MCP_REFRESH_WAIT_MS = 2_500

function boundConnect(work: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    work.then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      () => {
        clearTimeout(timer)
        resolve()
      },
    )
  })
}

export async function loadConfiguredMcpTools(
  servers: McpServerConfig[],
  opts?: McpLoadOptions,
): Promise<LoadedMcpTools> {
  const closing = new AbortController()
  const reaper = opts?.reaper ?? createMcpReaper()
  const context: McpConnectContext = {
    spawnFn: opts?.spawn ?? defaultSpawn,
    ...(opts?.elicit !== undefined ? { elicit: opts.elicit } : {}),
    reaper,
    timeouts: opts?.timeouts ?? {},
    closing: closing.signal,
  }
  const slots: InternalMcpSlot[] = servers.map((server) => ({
    server,
    state: 'connecting',
    tools: [],
  }))
  await Promise.all(slots.map((slot) => connectSlot(slot, context)))
  const snapshot = collectMcpSnapshot(slots)
  const pool: LoadedMcpTools = {
    tools: snapshot.tools,
    errors: snapshot.errors,
    bridge: snapshot.bridge,
    slots() {
      return slots.map((slot) => ({ name: slot.server.name, state: slot.state }))
    },
    async refresh() {
      if (closing.signal.aborted) return []
      const before = new Set(pool.tools.map((tool) => tool.name))
      const retry = slots.filter((slot) => slot.state === 'dead' || slot.state === 'connecting')
      if (retry.length > 0) {
        try {
          await Promise.all(
            retry.map((slot) =>
              boundConnect(connectSlot(slot, context), slot.timedOut ? 0 : MCP_REFRESH_WAIT_MS),
            ),
          )
        } catch {
          // one dead server must not abort the session
        }
      }
      const next = collectMcpSnapshot(slots)
      pool.tools = next.tools
      pool.errors = next.errors
      pool.bridge = next.bridge
      return next.tools.filter((tool) => !before.has(tool.name))
    },
    async close() {
      closing.abort()
      try {
        await Promise.all(
          slots.map(async (slot) => {
            await slot.inflight
            if (!slot.close) return
            try {
              await slot.close()
            } catch {
              // fail-open
            }
          }),
        )
      } finally {
        reaper.close()
      }
    },
  }
  return pool
}

async function connectSlot(
  slot: InternalMcpSlot,
  context: McpConnectContext,
): Promise<void> {
  if (slot.inflight) return slot.inflight
  slot.state = 'connecting'
  slot.inflight = (async () => {
    const previousClose = slot.close
    try {
      const loaded = await loadOneMcpServer(slot.server, context)
      if (previousClose) {
        try {
          await previousClose()
        } catch {
          // replaced
        }
      }
      slot.tools = loaded.tools
      slot.bridge = loaded.bridge
      slot.close = loaded.close
      slot.error = undefined
      slot.timedOut = false
      slot.state = 'ready'
    } catch (error) {
      slot.state = 'dead'
      slot.error = loadErrorMessage(error, slot.server)
      slot.timedOut = error instanceof McpTimeoutError
      slot.tools = []
      slot.bridge = undefined
      slot.close = previousClose
    } finally {
      slot.inflight = undefined
    }
  })()
  return slot.inflight
}

function collectMcpSnapshot(slots: InternalMcpSlot[]): {
  tools: Tool[]
  errors: McpLoadError[]
  bridge?: McpToolBridge
} {
  const tools: Tool[] = []
  const errors: McpLoadError[] = []
  const hosts: Array<{ name: string; bridge: McpToolBridge }> = []
  for (const slot of slots) {
    if (slot.state === 'ready') {
      tools.push(...slot.tools)
      if (slot.bridge) hosts.push({ name: slot.server.name, bridge: slot.bridge })
    } else if (slot.state === 'dead' && slot.error !== undefined) {
      errors.push({ name: slot.server.name, message: slot.error })
    }
  }
  if (hosts.length > 0) tools.push(...createMcpResourceTools(hosts))
  return {
    tools,
    errors,
    ...(hosts[0] !== undefined ? { bridge: hosts[0].bridge } : {}),
  }
}

interface ConnectedMcpServer {
  tools: Tool[]
  close: () => Promise<void>
  bridge?: McpToolBridge
}

async function loadOneMcpServer(
  server: McpServerConfig,
  context: McpConnectContext,
): Promise<ConnectedMcpServer> {
  if (server.type === 'http' || server.type === 'sse' || (server.url && !server.command)) {
    return loadHttpMcpServer(server, context)
  }
  return loadStdioMcpServer(server, context)
}

async function loadHttpMcpServer(
  server: McpServerConfig,
  context: McpConnectContext,
): Promise<ConnectedMcpServer> {
  if (!server.url) throw new Error('mcp http missing url')
  if (server.oauth !== undefined) {
    // A browser login has its own, longer limit, so it is done before the startup timeout begins.
    await untilClosed(
      ensureMcpOAuthAccess({
        serverName: server.name,
        oauth: server.oauth,
        resourceUrl: server.url,
        home: ravenclawHome(),
      }),
      context.closing,
    )
  }
  const transport = createHttpMcpTransport({
    url: server.url,
    ...(server.headers !== undefined ? { headers: server.headers } : {}),
    ...(server.type === 'sse' ? { mode: 'sse' as const } : { mode: 'http' as const }),
    ...(server.oauth !== undefined
      ? {
          oauth: {
            async getAccessToken() {
              const tokens = await ensureMcpOAuthAccess({
                serverName: server.name,
                oauth: server.oauth!,
                resourceUrl: server.url,
                home: ravenclawHome(),
              })
              return tokens.accessToken
            },
            async refreshAccessToken() {
              const existing = loadMcpOAuthTokens(server.name, ravenclawHome())
              if (!existing?.refreshToken) return undefined
              const tokens = await refreshMcpOAuth({
                serverName: server.name,
                oauth: server.oauth!,
                refreshToken: existing.refreshToken,
                resourceUrl: server.url,
                home: ravenclawHome(),
              })
              return tokens.accessToken
            },
          },
        }
      : {}),
  })
  const bridge = createMcpToolBridge(transport, bridgeOptions(context))
  const close = async () => {
    try {
      await bridge.close()
    } catch {
      // fail-open
    }
  }
  try {
    const tools = await untilClosed(loadMcpTools(bridge, mcpToolFilter(server)), context.closing)
    return { tools, close, bridge }
  } catch (error) {
    await close()
    throw error
  }
}

async function loadStdioMcpServer(
  server: McpServerConfig,
  context: McpConnectContext,
): Promise<ConnectedMcpServer> {
  const child = spawnMcpServer(server, context.spawnFn)
  if (!child.stdin || !child.stdout) {
    try {
      child.kill?.()
    } catch {
      // fail-open
    }
    throw new Error('mcp stdio missing')
  }

  const pgid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : undefined
  if (pgid !== undefined) context.reaper.register(pgid)
  const transport = createStdioMcpTransport(
    { stdin: child.stdin, stdout: child.stdout },
    { onInputError: (error) => running.inputFailed(error) },
  )
  const running = watchMcpProcess(server, child, {
    // An injected spawn may return any pid, so only a child spawned here is signalled as a group.
    ownsGroup: context.spawnFn === defaultSpawn,
    ...(context.timeouts.stopMs !== undefined ? { stopMs: context.timeouts.stopMs } : {}),
    onGone: (error) => transport.fail(error),
    // Until then the reaper still covers a host that exits during the shutdown.
    onStopped: () => {
      if (pgid !== undefined) context.reaper.unregister(pgid)
    },
  })
  const bridge = createMcpToolBridge(transport, bridgeOptions(context))
  const close = async (opts?: { now?: boolean }) => {
    try {
      await bridge.close()
    } catch {
      // fail-open
    }
    await running.stop(opts)
  }

  try {
    const tools = await untilClosed(loadMcpTools(bridge, mcpToolFilter(server)), context.closing)
    return { tools, close: () => close(), bridge }
  } catch (error) {
    await close({ now: true })
    throw error
  }
}

function bridgeOptions(context: McpConnectContext): McpToolBridgeOpts {
  const { initializeMs, listToolsMs } = context.timeouts
  return {
    ...(context.elicit !== undefined ? { elicit: context.elicit } : {}),
    ...(initializeMs !== undefined ? { initializeTimeoutMs: initializeMs } : {}),
    ...(listToolsMs !== undefined ? { listToolsTimeoutMs: listToolsMs } : {}),
  }
}

/** Rejects when the pool closes, so closing does not wait for a startup timeout. */
async function untilClosed<T>(work: Promise<T>, closing: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined
  const closed = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('MCP client is closed'))
    if (closing.aborted) onAbort()
    else closing.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([work, closed])
  } finally {
    if (onAbort) closing.removeEventListener('abort', onAbort)
  }
}

function mcpToolFilter(server: McpServerConfig): { tools?: string[]; excludeTools?: string[] } {
  const filter: { tools?: string[]; excludeTools?: string[] } = {}
  if (server.tools !== undefined) filter.tools = server.tools
  if (server.excludeTools !== undefined) filter.excludeTools = server.excludeTools
  return filter
}

/** Shown to the user and logged. The server may have written it, so it is bounded and redacted. */
function loadErrorMessage(error: unknown, server: McpServerConfig): string {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof McpServerGoneError || error instanceof McpTimeoutError) return message
  return quoteForeignText(message, server, 'start')
}
