import { MCP_ELICIT_TIMEOUT_MS, runMcpElicit } from './elicitation'
import {
  MCP_CLIENT_INFO,
  MCP_PROTOCOL_VERSION,
  MCP_STARTUP_TIMEOUT_MS,
  McpRpcError,
  type McpElicitFn,
  type McpRequestHandler,
  type McpStdioStreams,
  type McpStdioTransport,
  type McpToolBridge,
  type McpToolDescriptor,
  type McpTransport,
  type McpTransportHealth,
} from './types'

export interface McpToolBridgeOpts {
  elicit?: McpElicitFn
  elicitTimeoutMs?: number
  /** Limit for `initialize` plus the initialized notification. */
  initializeTimeoutMs?: number
  /** Limit for one `tools/list`, all pages together. */
  listToolsTimeoutMs?: number
  /** Limit for one `resources/list`. */
  listResourcesTimeoutMs?: number
}

export function createMcpToolBridge(
  transport: McpTransport,
  opts?: McpToolBridgeOpts,
): McpToolBridge {
  let initialized = false
  let offersResources = false
  let closed = false
  installServerRequestHandler(transport, opts)

  async function ensureReady(): Promise<void> {
    if (closed) throw new Error('MCP client is closed')
    if (initialized) return
    await withTimeout('initialize', opts?.initializeTimeoutMs, async (signal) => {
      const result = await transport.request(
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { elicitation: {} },
          clientInfo: {
            name: MCP_CLIENT_INFO.name,
            version: MCP_CLIENT_INFO.version,
          },
        },
        { signal },
      )
      offersResources = declaresResources(result)
      try {
        await transport.notify?.('notifications/initialized', {})
      } catch {
        // optional
      }
    })
    initialized = true
  }

  return {
    async listTools() {
      await ensureReady()
      return withTimeout('tools/list', opts?.listToolsTimeoutMs, async (signal) => {
        const tools: McpToolDescriptor[] = []
        let cursor: string | undefined
        do {
          const params = cursor === undefined ? {} : { cursor }
          const raw = await transport.request('tools/list', params, { signal })
          const page = parseListToolsResult(raw)
          tools.push(...page.tools)
          cursor = page.nextCursor
        } while (cursor !== undefined && !signal.aborted)
        return tools
      })
    },
    async callTool(name, input, opts) {
      await ensureReady()
      return transport.request(
        'tools/call',
        {
          name,
          arguments: input ?? {},
        },
        opts,
      )
    },
    async listResources() {
      await ensureReady()
      try {
        const raw = await withTimeout('resources/list', opts?.listResourcesTimeoutMs, (signal) =>
          transport.request('resources/list', {}, { signal }))
        return parseListResourcesResult(raw)
      } catch (error) {
        // Only a server without resources has none to list; any other failure must be seen.
        if (error instanceof McpRpcError && (error.code === -32601 || !offersResources)) return []
        throw error
      }
    },
    async readResource(uri) {
      await ensureReady()
      return parseReadResourceResult(await transport.request('resources/read', { uri }), uri)
    },
    async close() {
      if (closed) return
      closed = true
      await transport.close()
    },
  }
}

/** `initialize`, `tools/list` or `resources/list` was not answered in time. */
export class McpTimeoutError extends Error {}

/** Rejects after `ms` even if the transport ignores the signal, so a silent server cannot hang startup or hide other servers. */
async function withTimeout<T>(
  method: string,
  ms: number = MCP_STARTUP_TIMEOUT_MS,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ac = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new McpTimeoutError(`MCP ${method} timed out after ${ms} ms`))
      ac.abort()
    }, ms)
  })
  try {
    return await Promise.race([run(ac.signal), expired])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * MCP stdio transport: newline-delimited JSON-RPC over a child's stdin and stdout.
 * `onBroken` receives why the server can no longer be used (a stdin error such as EPIPE, or a line
 * over the limit), so the owner can name the server and call `fail`; without it the transport fails
 * by itself.
 */
export function createStdioMcpTransport(
  streams: McpStdioStreams,
  opts?: { onBroken?: (reason: string) => void; maxLineBytes?: number },
): McpStdioTransport {
  let nextId = 1
  let dead: Error | undefined
  let health: McpTransportHealth = 'connecting'
  let onRequest: McpRequestHandler | undefined
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

  const maxLineBytes = opts?.maxLineBytes ?? MAX_LINE_BYTES
  const onData = createMcpLineReader(
    maxLineBytes,
    (message) => {
      dispatchJsonRpcMessage(pending, message, (id, result, error) => {
        const payload: Record<string, unknown> = { jsonrpc: '2.0', id }
        if (error) payload.error = error
        else payload.result = result
        send(payload)
      }, () => onRequest)
    },
    () => broken(`sent a line over ${maxLineBytes} bytes`),
  )

  function fail(error: Error): void {
    if (dead) return
    dead = error
    health = 'dead'
    streams.stdout.off?.('data', onData)
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
  }

  function broken(reason: string): void {
    if (dead) return
    if (opts?.onBroken) opts.onBroken(reason)
    else fail(new Error(`MCP server ${reason}`))
  }

  function inputError(cause: unknown): void {
    broken(`closed its input (${cause instanceof Error ? cause.message : String(cause)})`)
  }

  function send(payload: Record<string, unknown>): void {
    if (dead) return
    try {
      streams.stdin.write(encodeMcpLine(payload))
    } catch (error) {
      inputError(error)
    }
  }

  streams.stdout.on('data', onData)
  // Stays attached after close: an unhandled 'error' event would end the host process.
  streams.stdin.on?.('error', inputError)

  return {
    setRequestHandler(handler) {
      onRequest = handler
    },
    request(method, params, opts) {
      if (dead) return Promise.reject(dead)
      const signal = opts?.signal
      if (signal?.aborted) return Promise.reject(abortError())
      const id = nextId++
      const payload: Record<string, unknown> = {
        jsonrpc: '2.0',
        id,
        method,
      }
      if (params !== undefined) payload.params = params
      return new Promise<unknown>((resolve, reject) => {
        const onAbort = () => {
          pending.delete(id)
          reject(abortError())
        }
        if (signal) signal.addEventListener('abort', onAbort, { once: true })
        pending.set(id, {
          resolve(value) {
            signal?.removeEventListener('abort', onAbort)
            if (health === 'connecting') health = 'ready'
            resolve(value)
          },
          reject(error) {
            signal?.removeEventListener('abort', onAbort)
            reject(error)
          },
        })
        send(payload)
      })
    },
    async notify(method, params) {
      if (dead) throw dead
      const payload: Record<string, unknown> = { jsonrpc: '2.0', method }
      if (params !== undefined) payload.params = params
      send(payload)
    },
    health() {
      return health
    },
    fail,
    async close() {
      if (dead) return
      fail(new Error('MCP transport is closed'))
      streams.stdin.end?.()
    },
  }
}

/** MCP stdio framing: one message per line. JSON escapes any newline inside a string. */
function encodeMcpLine(message: unknown): string {
  return `${JSON.stringify(message)}\n`
}

const LINE_FEED = 0x0a
/** Far above any real message (images are base64 in the line), but a server cannot fill the memory. */
const MAX_LINE_BYTES = 64 * 1024 * 1024

/**
 * Splits stdout into lines and hands on each JSON value. Lines are cut as bytes, so a chunk may
 * end inside a multibyte character. A line that is not JSON (a stray log) is ignored.
 * After a line over `maxBytes` the reader drops everything.
 */
function createMcpLineReader(
  maxBytes: number,
  onMessage: (message: unknown) => void,
  onTooLong: () => void,
): (chunk: Buffer | string) => void {
  let partial: Buffer[] = []
  let partialBytes = 0
  let stopped = false
  return (chunk) => {
    if (stopped) return
    let rest = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    while (true) {
      const end = rest.indexOf(LINE_FEED)
      const piece = end < 0 ? rest : rest.subarray(0, end)
      if (partialBytes + piece.length > maxBytes) {
        stopped = true
        partial = []
        onTooLong()
        return
      }
      if (piece.length > 0) partial.push(piece)
      partialBytes += piece.length
      if (end < 0) return
      const line = Buffer.concat(partial).toString('utf8').trim()
      partial = []
      partialBytes = 0
      rest = rest.subarray(end + 1)
      if (line === '') continue
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      // Protocol 2025-03-26 requires receivers to accept JSON-RPC batches.
      for (const item of Array.isArray(message) ? message : [message]) onMessage(item)
    }
  }
}

type JsonRpcErrorBody = { code: number; message: string }

function dispatchJsonRpcMessage(
  pending: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>,
  message: unknown,
  reply?: (id: unknown, result: unknown, error?: JsonRpcErrorBody) => void,
  handlerOf?: () => McpRequestHandler | undefined,
): void {
  if (!message || typeof message !== 'object') return
  const rec = message as {
    id?: unknown
    method?: unknown
    params?: unknown
    result?: unknown
    error?: unknown
  }
  if (
    typeof rec.method === 'string' &&
    isJsonRpcId(rec.id) &&
    rec.result === undefined &&
    rec.error === undefined
  ) {
    void answerServerRequest(rec.method, rec.params, rec.id, reply, handlerOf)
    return
  }
  if (typeof rec.id !== 'number') return
  const waiter = pending.get(rec.id)
  if (!waiter) return
  pending.delete(rec.id)
  if (rec.error !== undefined && rec.error !== null) {
    waiter.reject(jsonRpcError(rec.error))
    return
  }
  waiter.resolve(rec.result)
}

async function answerServerRequest(
  method: string,
  params: unknown,
  id: unknown,
  reply?: (id: unknown, result: unknown, error?: JsonRpcErrorBody) => void,
  handlerOf?: () => McpRequestHandler | undefined,
): Promise<void> {
  const handler = handlerOf?.()
  if (!handler || !reply) {
    reply?.(id, undefined, { code: -32601, message: 'Method not found' })
    return
  }
  try {
    reply(id, await handler(method, params))
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Internal error'
    const code = /not found/i.test(message) ? -32601 : -32603
    reply(id, undefined, { code, message })
  }
}

function isJsonRpcId(id: unknown): id is number | string {
  return typeof id === 'number' || (typeof id === 'string' && id.length > 0)
}

/** Requests a server may send: `ping`, which every party must answer, and `elicitation/create`. */
function installServerRequestHandler(transport: McpTransport, opts?: McpToolBridgeOpts): void {
  if (!transport.setRequestHandler) return
  transport.setRequestHandler(async (method, params) => {
    if (method === 'ping') return {}
    if (method !== 'elicitation/create') {
      throw Object.assign(new Error('Method not found'), { code: -32601 })
    }
    return runMcpElicit(params, opts?.elicit, opts?.elicitTimeoutMs ?? MCP_ELICIT_TIMEOUT_MS)
  })
}

export function jsonRpcError(error: unknown): McpRpcError {
  const { message, code } = (error && typeof error === 'object' ? error : {}) as {
    message?: unknown
    code?: unknown
  }
  return new McpRpcError(
    typeof message === 'string' && message.length > 0 ? message : 'MCP JSON-RPC error',
    typeof code === 'number' ? code : undefined,
  )
}

function declaresResources(initializeResult: unknown): boolean {
  const { capabilities } = (initializeResult ?? {}) as { capabilities?: { resources?: unknown } | null }
  return capabilities?.resources !== undefined
}

function parseListToolsResult(raw: unknown): { tools: McpToolDescriptor[]; nextCursor?: string } {
  if (!raw || typeof raw !== 'object' || !('tools' in raw) || !Array.isArray((raw as { tools: unknown }).tools)) {
    throw new Error('MCP tools/list returned a malformed payload')
  }
  const rec = raw as { tools: unknown[]; nextCursor?: unknown }
  const tools: McpToolDescriptor[] = []
  for (const item of rec.tools) {
    const descriptor = normalizeToolDescriptor(item)
    if (descriptor) tools.push(descriptor)
  }
  if (typeof rec.nextCursor === 'string' && rec.nextCursor.length > 0) {
    return { tools, nextCursor: rec.nextCursor }
  }
  return { tools }
}

function parseListResourcesResult(raw: unknown): import('./types').McpResource[] {
  if (!raw || typeof raw !== 'object' || !('resources' in raw) || !Array.isArray((raw as { resources: unknown }).resources)) {
    return []
  }
  const out: import('./types').McpResource[] = []
  for (const item of (raw as { resources: unknown[] }).resources) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { uri?: unknown; name?: unknown; mimeType?: unknown; description?: unknown }
    if (typeof rec.uri !== 'string' || rec.uri.length === 0) continue
    const row: import('./types').McpResource = { uri: rec.uri }
    if (typeof rec.name === 'string') row.name = rec.name
    if (typeof rec.mimeType === 'string') row.mimeType = rec.mimeType
    if (typeof rec.description === 'string') row.description = rec.description
    out.push(row)
  }
  return out
}

function parseReadResourceResult(raw: unknown, uri: string): import('./types').McpResourceContents {
  if (!raw || typeof raw !== 'object') return { uri }
  const rec = raw as { contents?: unknown }
  const first = Array.isArray(rec.contents) ? rec.contents[0] : raw
  if (!first || typeof first !== 'object') return { uri }
  const item = first as { uri?: unknown; mimeType?: unknown; text?: unknown; blob?: unknown }
  const out: import('./types').McpResourceContents = {
    uri: typeof item.uri === 'string' && item.uri.length > 0 ? item.uri : uri,
  }
  if (typeof item.mimeType === 'string') out.mimeType = item.mimeType
  if (typeof item.text === 'string') out.text = item.text
  if (typeof item.blob === 'string') out.blob = item.blob
  return out
}

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' })
}

function normalizeToolDescriptor(item: unknown): McpToolDescriptor | undefined {
  if (!item || typeof item !== 'object') return undefined
  const rec = item as { name?: unknown; description?: unknown; inputSchema?: unknown }
  if (typeof rec.name !== 'string' || rec.name.length === 0) return undefined
  return {
    name: rec.name,
    description: typeof rec.description === 'string' ? rec.description : '',
    inputSchema:
      rec.inputSchema && typeof rec.inputSchema === 'object' ? rec.inputSchema : { type: 'object' },
  }
}
