import type { RoundEnd, UserSubmitInput } from '@ravenclaw/core'
import {
  ACP_METHODS,
  AGENT_INFO,
  JSON_RPC_INVALID_PARAMS,
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_METHOD_NOT_FOUND,
  PERMISSION_OPTIONS,
  PERMISSION_TIMEOUT_MS,
  PROTOCOL_VERSION,
  isJsonRpcRequest,
  isRoundEnd,
  jsonRpcError,
  jsonRpcResult,
  parseIncoming,
  permissionOutcome,
  promptToSubmit,
  roundEndToStopReason,
  toSessionUpdate,
  editProposalFromInput,
  isSensitiveEditInput,
  type AcpPermissionAnswer,
  type AgentCapabilities,
  type InitializeResult,
  type JsonRpcId,
  type JsonRpcIncoming,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type SessionNewParams,
  type SessionRequestPermissionParams,
  type SessionUpdate,
} from './protocol'

export type AcpEngine = {
  submitMessage(input: UserSubmitInput): AsyncGenerator<unknown, unknown>
  abort(kind?: 'cancel' | 'interrupt'): void
  replayPendingAsks?: () => AsyncGenerator<unknown, void>
}

export type AcpSessionNewOptions = SessionNewParams

export type AcpPermissionAsk = {
  id: string
  tool: string
  input: unknown
  message: string
  allowOnce?: boolean
}

export type AcpEngineFactoryOpts = AcpSessionNewOptions & {
  requestPermission?: (
    event: AcpPermissionAsk,
    signal?: AbortSignal,
  ) => Promise<AcpPermissionAnswer>
}

export type AcpEngineFactory = (sessionId: string, opts?: AcpEngineFactoryOpts) => AcpEngine

export type AcpServerOptions = {
  engineFactory: AcpEngineFactory
  loadEngine?: (
    sessionId: string,
    opts?: AcpEngineFactoryOpts,
  ) => AcpEngine | Promise<AcpEngine>
  notify?: (notification: JsonRpcNotification) => void
  request?: (req: JsonRpcRequest) => Promise<unknown>
  permissionTimeoutMs?: number
  wait?: (ms: number) => Promise<void>
}

export type AcpServer = {
  handle(message: unknown): Promise<JsonRpcResponse>
}

export function createAcpServer(opts: AcpServerOptions): AcpServer {
  const sessions = new Map<string, AcpEngine>()
  const notify = opts.notify
  const answered = new Map<string, AcpPermissionAnswer>()
  const permissionFlights = new Map<string, Promise<AcpPermissionAnswer>>()
  const expiredSessions = new Set<string>()
  let nextRequestId = 1
  // Inline ACP image blocks map onto UserSubmitInput.images (mediaType + data).
  const capabilities: AgentCapabilities = {
    loadSession: opts.loadEngine !== undefined,
    promptCapabilities: { image: true, audio: false, embeddedContext: false },
  }

  function emit(sessionId: string, update: SessionUpdate): void {
    if (!notify) return
    notify({
      jsonrpc: '2.0',
      method: ACP_METHODS.sessionUpdate,
      params: { sessionId, update },
    })
  }

  function factoryOpts(sessionId: string, extra?: AcpSessionNewOptions): AcpEngineFactoryOpts {
    return {
      ...extra,
      requestPermission: (event, signal) => askPermission(sessionId, event, signal),
    }
  }

  async function askPermission(
    sessionId: string,
    event: AcpPermissionAsk,
    signal?: AbortSignal,
  ): Promise<AcpPermissionAnswer> {
    const cached = answered.get(event.id)
    if (cached) return cached
    const inflight = permissionFlights.get(event.id)
    if (inflight) return inflight

    if (!opts.request) {
      answered.set(event.id, 'deny')
      return 'deny'
    }
    if (signal?.aborted) {
      throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    }

    const flight = askPermissionOnce(sessionId, event, signal)
    permissionFlights.set(event.id, flight)
    try {
      return await flight
    } catch (error) {
      if (isAskWaiterExpired(error)) expiredSessions.add(sessionId)
      throw error
    } finally {
      if (permissionFlights.get(event.id) === flight) permissionFlights.delete(event.id)
    }
  }

  async function askPermissionOnce(
    sessionId: string,
    event: AcpPermissionAsk,
    signal?: AbortSignal,
  ): Promise<AcpPermissionAnswer> {

    const proposal = editProposalFromInput(event.tool, event.input)
    const allowOnce = event.allowOnce === true || isSensitiveEditInput(event.tool, event.input)
    const params: SessionRequestPermissionParams = {
      sessionId,
      title: `Allow ${event.tool}?`,
      toolCall: {
        toolCallId: event.id,
        title: event.tool,
        kind: 'other',
        status: 'pending',
        rawInput: event.input,
      },
      options: allowOnce
        ? PERMISSION_OPTIONS.filter((option) => option.optionId !== 'allow_always')
        : PERMISSION_OPTIONS,
    }
    if (event.message !== '') params.description = event.message
    if (proposal) {
      params.path = proposal.path
      params.newText = proposal.newText
      if (proposal.oldText !== undefined) params.oldText = proposal.oldText
    }

    const req: JsonRpcRequest = {
      jsonrpc: '2.0',
      id: `rc-perm-${nextRequestId++}`,
      method: ACP_METHODS.sessionRequestPermission,
      params,
    }

    const request = opts.request
    if (!request) {
      answered.set(event.id, 'deny')
      return 'deny'
    }
    const timeoutMs = opts.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS
    const wait = opts.wait ?? defaultWait
    const answer = await racePermission(request(req), wait(timeoutMs), signal)
    const resolved = allowOnce && answer === 'allow_always' ? 'allow' : answer
    answered.set(event.id, resolved)
    return resolved
  }

  async function handleInitialize(id: JsonRpcId | null): Promise<JsonRpcResponse> {
    const result: InitializeResult = {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: capabilities,
      agentInfo: AGENT_INFO,
      authMethods: [],
    }
    return jsonRpcResult(id, result)
  }

  function handleSessionNew(id: JsonRpcId | null, params: unknown): JsonRpcResponse {
    const sessionId = crypto.randomUUID()
    sessions.set(sessionId, opts.engineFactory(sessionId, factoryOpts(sessionId, parseSessionNewParams(params))))
    return jsonRpcResult(id, { sessionId })
  }

  async function handleSessionPrompt(
    id: JsonRpcId | null,
    params: unknown,
  ): Promise<JsonRpcResponse> {
    const parsed = parseSessionParams(params)
    if (!parsed) {
      return jsonRpcError(id, JSON_RPC_INVALID_PARAMS, 'Invalid params')
    }
    const engine = sessions.get(parsed.sessionId)
    if (!engine) {
      return jsonRpcError(id, JSON_RPC_INVALID_PARAMS, 'Unknown session')
    }
    const input = promptToSubmit(
      params && typeof params === 'object' ? (params as { prompt?: unknown }).prompt : undefined,
    )
    expiredSessions.delete(parsed.sessionId)
    try {
      await drainReplay(engine)
    } catch (error) {
      if (isAskWaiterExpired(error)) {
        emit(parsed.sessionId, { sessionUpdate: 'done', stopReason: 'cancelled' })
        return jsonRpcResult(id, { stopReason: 'cancelled' })
      }
      throw error
    }
    const gen = engine.submitMessage(input)
    let end: unknown
    let shown = ''
    while (true) {
      let next: IteratorResult<unknown, unknown>
      try {
        next = await gen.next()
      } catch (error) {
        if (isAskWaiterExpired(error)) {
          expiredSessions.add(parsed.sessionId)
          await abandonSubmit(gen)
          break
        }
        throw error
      }
      if (next.done) {
        if (isRoundEnd(next.value)) end = next.value
        break
      }
      const event = next.value
      if (isYieldedRoundEnd(event)) {
        end = event.end
        continue
      }
      if (isPermissionAsk(event)) {
        try {
          await askPermission(parsed.sessionId, event)
        } catch (error) {
          if (isAskWaiterExpired(error)) {
            expiredSessions.add(parsed.sessionId)
            await abandonSubmit(gen)
            break
          }
          throw error
        }
        continue
      }
      const update = toSessionUpdate(event, shown)
      if (update?.sessionUpdate === 'agent_message_chunk') shown = `${shown}${update.content.text}`.slice(-2)
      if (update) emit(parsed.sessionId, update)
    }
    if (expiredSessions.has(parsed.sessionId)) {
      expiredSessions.delete(parsed.sessionId)
      emit(parsed.sessionId, { sessionUpdate: 'done', stopReason: 'cancelled' })
      return jsonRpcResult(id, { stopReason: 'cancelled' })
    }
    const stopReason = roundEndToStopReason(end)
    emit(parsed.sessionId, { sessionUpdate: 'done', stopReason })
    return jsonRpcResult(id, { stopReason })
  }

  async function handleSessionLoad(
    id: JsonRpcId | null,
    params: unknown,
  ): Promise<JsonRpcResponse> {
    const parsed = parseSessionParams(params)
    if (!parsed) {
      return jsonRpcError(id, JSON_RPC_INVALID_PARAMS, 'Invalid params')
    }
    const live = sessions.get(parsed.sessionId)
    if (live) {
      try {
        await drainReplay(live)
      } catch (error) {
        if (!isAskWaiterExpired(error)) {
          return jsonRpcError(
            id,
            JSON_RPC_INVALID_PARAMS,
            error instanceof Error ? error.message : 'Unknown session',
          )
        }
      }
      return jsonRpcResult(id, { sessionId: parsed.sessionId })
    }
    if (!opts.loadEngine) {
      return jsonRpcError(id, JSON_RPC_METHOD_NOT_FOUND, 'Method not found')
    }
    try {
      const engine = await opts.loadEngine(parsed.sessionId, factoryOpts(parsed.sessionId))
      sessions.set(parsed.sessionId, engine)
      try {
        await drainReplay(engine)
      } catch (error) {
        if (!isAskWaiterExpired(error)) throw error
      }
      return jsonRpcResult(id, { sessionId: parsed.sessionId })
    } catch (error) {
      return jsonRpcError(
        id,
        JSON_RPC_INVALID_PARAMS,
        error instanceof Error ? error.message : 'Unknown session',
      )
    }
  }

  function handleSessionCancel(id: JsonRpcId | null, params: unknown): JsonRpcResponse {
    const parsed = parseSessionParams(params)
    if (parsed) sessions.get(parsed.sessionId)?.abort('cancel')
    return jsonRpcResult(id, null)
  }

  return {
    async handle(message: unknown): Promise<JsonRpcResponse> {
      const incoming = parseIncoming(message)
      if (!incoming) {
        return jsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request')
      }
      const id = requestId(incoming)
      switch (incoming.method) {
        case ACP_METHODS.initialize:
          return handleInitialize(id)
        case ACP_METHODS.sessionNew:
          return handleSessionNew(id, incoming.params)
        case ACP_METHODS.sessionLoad:
          return handleSessionLoad(id, incoming.params)
        case ACP_METHODS.sessionPrompt:
          return handleSessionPrompt(id, incoming.params)
        case ACP_METHODS.sessionCancel:
          return handleSessionCancel(id, incoming.params)
        default:
          return jsonRpcError(id, JSON_RPC_METHOD_NOT_FOUND, 'Method not found')
      }
    },
  }
}

function requestId(message: JsonRpcIncoming): JsonRpcId | null {
  return isJsonRpcRequest(message) ? message.id : null
}

function parseSessionParams(params: unknown): { sessionId: string } | undefined {
  if (!params || typeof params !== 'object') return undefined
  const sessionId = (params as { sessionId?: unknown }).sessionId
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  return { sessionId }
}

function parseSessionNewParams(params: unknown): AcpSessionNewOptions {
  if (!params || typeof params !== 'object') return {}
  const rec = params as Record<string, unknown>
  const out: AcpSessionNewOptions = {}
  if (typeof rec.cwd === 'string' && rec.cwd !== '') out.cwd = rec.cwd
  if (typeof rec.model === 'string' && rec.model !== '') out.model = rec.model
  if (Array.isArray(rec.mcpServers)) out.mcpServers = rec.mcpServers
  return out
}

function isYieldedRoundEnd(event: unknown): event is { type: 'round_end'; end: RoundEnd } {
  if (!event || typeof event !== 'object') return false
  const e = event as { type?: unknown; end?: unknown }
  return e.type === 'round_end' && isRoundEnd(e.end)
}

function isPermissionAsk(event: unknown): event is AcpPermissionAsk & { type: 'permission_ask' } {
  if (!event || typeof event !== 'object') return false
  const e = event as { type?: unknown; id?: unknown; tool?: unknown; input?: unknown; message?: unknown }
  if (e.type !== 'permission_ask' || typeof e.id !== 'string' || typeof e.tool !== 'string') {
    return false
  }
  return true
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function isAskWaiterExpired(error: unknown): boolean {
  return error instanceof Error && error.name === 'AskWaiterExpired'
}

async function abandonSubmit(gen: AsyncGenerator<unknown, unknown>): Promise<void> {
  try {
    await gen.return(undefined)
  } catch {
    // generator already closed
  }
}

async function drainReplay(engine: AcpEngine): Promise<void> {
  if (typeof engine.replayPendingAsks !== 'function') return
  for await (const _event of engine.replayPendingAsks()) {
    // engine askUser already requests permission
  }
}

async function racePermission(
  request: Promise<unknown>,
  timeout: Promise<void>,
  signal?: AbortSignal,
): Promise<AcpPermissionAnswer> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (answer: AcpPermissionAnswer) => {
      if (settled) return
      settled = true
      resolve(answer)
    }
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    void request.then((result) => finish(permissionOutcome(result))).catch(() => finish('deny'))
    void timeout
      .then(() =>
        fail(Object.assign(new Error('permission waiter expired'), { name: 'AskWaiterExpired' })),
      )
      .catch(() => finish('deny'))
    if (!signal) return
    const onAbort = () =>
      fail(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}
