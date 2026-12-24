import { AsyncLocalStorage } from 'node:async_hooks'
import { loadSessionMap, resolveSessionId, saveSessionMap, type UserSubmitInput } from '@ravenclaw/core'
import { openNewSession, resumeRuntime, type CliRuntime, type CliRuntimeBase } from '../engine'
import { singleFlight, startMailboxPoller } from '../serve'

export type ChatPermissionAnswer = 'allow' | 'deny' | 'allow_always' | 'ignored'

export type ChatAsk = (
  event: { id: string; tool: string; message: string; childSessionId?: string },
  signal: AbortSignal,
) => Promise<ChatPermissionAnswer>

export interface ChatOpenSessionReq {
  sessionKey: string
  permissionMode: 'default' | 'dontAsk'
  askUser: ChatAsk
  replayPending?: boolean
}

export interface ChatBoundSession {
  sessionId: string
  submitMessage: (input: UserSubmitInput) => AsyncGenerator<unknown, unknown>
  applyAskAnswer?: (
    callId: string,
    answer: ChatPermissionAnswer,
  ) => Promise<'matched' | 'unmatched'>
  listPendingAsks?: () => Promise<Array<{ callId: string }>>
  getPendingAsk?: (callId: string) => Promise<{ callId: string } | undefined>
}

export interface ChatSessionHost {
  engines: Map<string, CliRuntime>
  turnFlights: Map<string, Promise<unknown>>
  openSession(req: ChatOpenSessionReq): Promise<ChatBoundSession>
  startMailbox(): () => void
  shutdown(): Promise<void>
}

export function createChatSessionHost(opts: {
  home: string
  shared: CliRuntimeBase
  newId?: () => string
  openNewSession?: typeof openNewSession
  resumeRuntime?: typeof resumeRuntime
}): ChatSessionHost {
  const map = loadSessionMap(opts.home)
  const engines = new Map<string, CliRuntime>()
  const opening = new Map<string, Promise<CliRuntime>>()
  const turnFlights = new Map<string, Promise<unknown>>()
  const replayed = new Set<string>()
  const replaying = new Set<string>()
  const askStore = new AsyncLocalStorage<ChatAsk>()
  const openNew = opts.openNewSession ?? openNewSession
  const resume = opts.resumeRuntime ?? resumeRuntime
  const newId = opts.newId ?? (() => crypto.randomUUID())

  opts.shared.ask.bind(async (event, signal) => {
    const ask = askStore.getStore()
    if (!ask) return 'deny'
    const forwarded: Parameters<ChatAsk>[0] = {
      id: event.id,
      tool: event.tool,
      message: event.message,
    }
    if (event.childSessionId !== undefined) forwarded.childSessionId = event.childSessionId
    return ask(forwarded, signal)
  })

  async function openSession(req: ChatOpenSessionReq): Promise<ChatBoundSession> {
    const resolvedId = resolveSessionId(map, req.sessionKey, newId)
    if (resolvedId.created) saveSessionMap(map, opts.home)
    const runtime = await singleFlight(opening, resolvedId.id, async () => {
      const cached = engines.get(resolvedId.id)
      if (cached) return cached
      const boot = {
        ...opts.shared,
        config: { ...opts.shared.config, permissionMode: req.permissionMode },
      }
      const opened = resolvedId.created
        ? await openNew(boot, { sessionId: resolvedId.id })
        : await resume(boot, resolvedId.id)
      if (opened.engine.session.permissionMode !== req.permissionMode) {
        await opened.engine.setPermissionMode(req.permissionMode)
      }
      engines.set(resolvedId.id, opened)
      return opened
    })
    const sessionId = runtime.engine.session.id
    if (req.replayPending !== false && !replayed.has(sessionId) && !replaying.has(sessionId)) {
      replaying.add(sessionId)
      try {
        const replay = runtime.engine.replayPendingAsks
        if (typeof replay === 'function') {
          await askStore.run(req.askUser, async () => {
            for await (const _event of replay.call(runtime.engine)) {
              // Slack/Discord askUser re-posts the leftover prompt
            }
          })
        }
        replayed.add(sessionId)
      } finally {
        replaying.delete(sessionId)
      }
    }
    const bound: ChatBoundSession = {
      sessionId: runtime.engine.session.id,
      async *submitMessage(input: UserSubmitInput) {
        const gen = runtime.engine.submitMessage(input)
        while (true) {
          const next = await askStore.run(req.askUser, () => gen.next())
          if (next.done) return next.value
          yield next.value
        }
      },
    }
    if (typeof runtime.engine.applyAskAnswer === 'function') {
      bound.applyAskAnswer = (callId, answer) => runtime.engine.applyAskAnswer(callId, answer)
    }
    if (typeof runtime.store?.listPendingAsks === 'function') {
      bound.listPendingAsks = async () => {
        const parentId = runtime.engine.session.id
        const own = await runtime.store.listPendingAsks(parentId)
        if (typeof runtime.store.listSessions !== 'function') return own
        const children = await runtime.store.listSessions({ parentSessionId: parentId })
        const nested = []
        for (const child of children) {
          nested.push(...(await runtime.store.listPendingAsks(child.id)))
        }
        return [...own, ...nested]
      }
    }
    if (typeof runtime.store?.getPendingAsk === 'function') {
      bound.getPendingAsk = (callId) => runtime.store.getPendingAsk(callId)
    }
    return bound
  }

  let stopped = false
  async function shutdown(): Promise<void> {
    if (stopped) return
    stopped = true
    await Promise.allSettled([...turnFlights.values()])
    for (const runtime of engines.values()) {
      await runtime.engine.close?.()
      await runtime.mcpCloser?.()
    }
  }

  return {
    engines,
    turnFlights,
    openSession,
    startMailbox() {
      return startMailboxPoller(engines, turnFlights)
    },
    shutdown,
  }
}
