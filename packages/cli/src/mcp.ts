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
  /** Wait before the last retry of a server that did not start; 60 s by default. */
  retryMs?: number
}

export interface McpLoadOptions {
  spawn?: McpSpawnFn
  elicit?: McpElicitFn
  reaper?: McpReaper
  timeouts?: McpTimeouts
  /** The host has `/resume`, which starts the servers again. Default true. */
  canResume?: boolean
}

/** What every connection attempt of one pool shares. */
interface McpConnectContext {
  spawnFn: McpSpawnFn
  elicit?: McpElicitFn
  reaper: McpReaper
  timeouts: McpTimeouts
  restartHint: string
  /** Aborted when the pool closes, so a server that is still connecting is ended. */
  closing: AbortSignal
}

export interface McpLoadError {
  name: string
  message: string
}

/** `dead`: did not start, may be retried. `failed`: ended after it was ready, not started again. */
export type McpSlotState = 'connecting' | 'ready' | 'dead' | 'failed'

export interface McpServerSlot {
  name: string
  state: McpSlotState
  /** Why a `failed` server ended. */
  error?: string
}

export interface LoadedMcpTools {
  tools: Tool[]
  close: () => Promise<void>
  bridge?: McpToolBridge | undefined
  errors: McpLoadError[]
  refresh: () => Promise<Tool[]>
  slots: () => McpServerSlot[]
}

interface InternalMcpSlot {
  server: McpServerConfig
  state: McpSlotState
  tools: Tool[]
  bridge?: McpToolBridge | undefined
  close?: (() => Promise<void>) | undefined
  error?: string | undefined
  /** The last attempt ran into a startup timeout: refresh retries, but does not wait for it. */
  timedOut?: boolean
  tries: number
  retryAt: number
  inflight?: Promise<void> | undefined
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
/** First start included. The second try comes with the next refresh, the last one after MCP_RETRY_MS. */
const MCP_MAX_TRIES = 3
const MCP_RETRY_MS = 60_000
/** Each new engine starts every configured server. In the TUIs `/new` keeps the engine; elsewhere a new session has its own. */
const RESUME_HINT = 'It is not restarted automatically; /resume or starting RavenClaw again starts it.'
const NEW_SESSION_HINT = 'It is not restarted automatically; a new session or a restart of RavenClaw starts it.'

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
    restartHint: opts?.canResume === false ? NEW_SESSION_HINT : RESUME_HINT,
    closing: closing.signal,
  }
  const slots: InternalMcpSlot[] = servers.map((server) => ({
    server,
    state: 'connecting',
    tools: [],
    tries: 0,
    retryAt: 0,
  }))
  await Promise.all(slots.map((slot) => connectSlot(slot, context)))
  const snapshot = collectMcpSnapshot(slots)
  const pool: LoadedMcpTools = {
    tools: snapshot.tools,
    errors: snapshot.errors,
    bridge: snapshot.bridge,
    slots() {
      return slots.map((slot) => ({
        name: slot.server.name,
        state: slot.state,
        ...(slot.state === 'failed' && slot.error !== undefined ? { error: slot.error } : {}),
      }))
    },
    async refresh() {
      if (closing.signal.aborted) return []
      const before = new Set(pool.tools.map((tool) => tool.name))
      const retry = slots.filter(
        (slot) =>
          slot.state === 'connecting' ||
          (slot.state === 'dead' && slot.tries < MCP_MAX_TRIES && Date.now() >= slot.retryAt),
      )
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
  slot.tries += 1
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
      loaded.onLost?.((error) => {
        slot.state = 'failed'
        slot.error = loadErrorMessage(error, slot.server)
      })
    } catch (error) {
      slot.state = 'dead'
      slot.error = loadErrorMessage(error, slot.server)
      slot.timedOut = error instanceof McpTimeoutError
      slot.retryAt = slot.tries === 1 ? 0 : Date.now() + (context.timeouts.retryMs ?? MCP_RETRY_MS)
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
    // A failed server keeps its tools: calling them gives the reason.
    if (slot.state === 'ready' || slot.state === 'failed') {
      tools.push(...slot.tools)
      if (slot.bridge) hosts.push({ name: slot.server.name, bridge: resourceBridge(slot.bridge, slot.server) })
    }
    if (slot.state !== 'ready' && slot.error !== undefined) {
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

/** The resource tools print errors as text, so they get the same redaction as load errors. */
function resourceBridge(bridge: McpToolBridge, server: McpServerConfig): McpToolBridge {
  const quoted = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work
    } catch (error) {
      throw new Error(loadErrorMessage(error, server))
    }
  }
  return {
    ...bridge,
    listResources: () => quoted(bridge.listResources()),
    readResource: (uri) => quoted(bridge.readResource(uri)),
  }
}

interface ConnectedMcpServer {
  tools: Tool[]
  close: () => Promise<void>
  bridge?: McpToolBridge
  /** Calls the listener once if the server ends without being closed, also if it already has. */
  onLost?: (listener: (error: Error) => void) => void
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
                ...(server.url !== undefined ? { resourceUrl: server.url } : {}),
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
                ...(server.url !== undefined ? { resourceUrl: server.url } : {}),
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
    { onBroken: (why) => running.broken(why) },
  )
  let started = false
  let closed = false
  let lost: Error | undefined
  let lostListener: ((error: Error) => void) | undefined
  const running = watchMcpProcess(server, child, {
    // An injected spawn may return any pid, so only a child spawned here is signalled as a group.
    ownsGroup: context.spawnFn === defaultSpawn,
    ...(context.timeouts.stopMs !== undefined ? { stopMs: context.timeouts.stopMs } : {}),
    onGone: (error) => {
      const reason = started ? new McpServerGoneError(`${error.message}. ${context.restartHint}`) : error
      transport.fail(reason)
      if (closed) return
      lost = reason
      lostListener?.(reason)
    },
    // Until then the reaper still covers a host that exits during the shutdown.
    onStopped: () => {
      if (pgid !== undefined) context.reaper.unregister(pgid)
    },
  })
  const bridge = createMcpToolBridge(transport, bridgeOptions(context))
  const close = async (opts?: { now?: boolean }) => {
    closed = true
    try {
      await bridge.close()
    } catch {
      // fail-open
    }
    await running.stop(opts)
  }

  try {
    const tools = await untilClosed(loadMcpTools(bridge, mcpToolFilter(server)), context.closing)
    started = true
    return {
      tools,
      close: () => close(),
      bridge,
      onLost(listener) {
        if (lost) listener(lost)
        else lostListener = listener
      },
    }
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

/** Shown to the user or the model, and logged. The server may have written it, so it is bounded and redacted. */
function loadErrorMessage(error: unknown, server: McpServerConfig): string {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof McpServerGoneError || error instanceof McpTimeoutError) return message
  return quoteForeignText(message, server, 'start')
}
