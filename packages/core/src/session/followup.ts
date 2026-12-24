import type { RoundEnd, SessionEngine, SessionRecord, StreamEvent } from '../types'

export function lastEndWrittenThisTurn(
  before: RoundEnd | undefined,
  after: RoundEnd | undefined,
): RoundEnd | undefined {
  if (after == null || after === before) return undefined
  return after
}

export async function listDescendantSessionIds(
  store: { listSessions(filter: { parentSessionId: string }): Promise<Array<{ id: string }>> },
  sessionId: string,
): Promise<string[]> {
  const out: string[] = []
  const seen = new Set<string>([sessionId])
  const queue = [sessionId]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    const children = await store.listSessions({ parentSessionId: current })
    for (const child of children) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      out.push(child.id)
      queue.push(child.id)
    }
  }
  return out
}

export async function listOwnedPendingAsks(
  store:
    | {
        listPendingAsks?: (sessionId: string) => Promise<unknown[]>
        listSessions?: (filter: { parentSessionId: string }) => Promise<Array<{ id: string }>>
      }
    | undefined,
  sessionId: string,
): Promise<unknown[]> {
  if (!store?.listPendingAsks) return []
  const own = await store.listPendingAsks(sessionId)
  const listSessions = store.listSessions?.bind(store)
  if (!listSessions) return own
  const nested: unknown[] = []
  for (const id of await listDescendantSessionIds({ listSessions }, sessionId)) {
    nested.push(...(await store.listPendingAsks(id)))
  }
  return [...own, ...nested]
}

export function followupNotice(text: string | null): string {
  return text == null || text === '' ? 'no follow-up' : text
}

export async function writeFollowup(
  session: SessionRecord,
  store: { upsertSession(session: SessionRecord): Promise<void> },
  text: string | null,
): Promise<{ ok: true } | { ok: false; notice: string }> {
  if (text !== null) {
    const trimmed = text.trim()
    if (trimmed === '') return { ok: false, notice: 'follow-up text required' }
    const next: SessionRecord = { ...session, followup: trimmed, updatedAt: Date.now() }
    try {
      await store.upsertSession(next)
    } catch {
      return { ok: false, notice: 'follow-up persist failed' }
    }
    session.followup = trimmed
    session.updatedAt = next.updatedAt
    return { ok: true }
  }
  const next: SessionRecord = { ...session, updatedAt: Date.now() }
  delete next.followup
  await store.upsertSession(next)
  delete session.followup
  session.updatedAt = next.updatedAt
  return { ok: true }
}

const RUN_REASONS = new Set(['completed', 'hook_stopped', 'max_rounds', 'context_full', 'completed_unverified', 'verification_failed', 'tool_stalled'])
const CLEAR_REASONS = new Set([
  'cancelled',
  'aborted',
  'model_error',
  'persist_failed',
  'results_persist_failed',
])

/**
 * Host's answer to "may the follow-up still run?". `detached`: the host no longer
 * owns this engine (resume, exit), so the slot stays persisted for whoever does.
 * `cancelled`: a cancel arrived after the turn ended, so the slot is cleared.
 * The answer may be a promise: a `/clear` that is still running decides it.
 */
export type FollowupGate = 'run' | 'cancelled' | 'detached'

/** Lets an interactive host render the follow-up turn, which runs inside the helper. */
export type FollowupObserver = {
  onStart?: ((text: string) => void) | undefined
  onEvent?: ((event: StreamEvent) => void) | undefined
  onEnd?: ((end: RoundEnd) => void) | undefined
}

export async function maybeRunFollowup(opts: FollowupObserver & {
  engine: {
    submitMessage: SessionEngine['submitMessage']
    getFollowup: () => string | null
    clearFollowup: () => Promise<void>
    setFollowup?: SessionEngine['setFollowup']
    liveTurnId: () => string | null
    whenTreeStop?: () => Promise<{ descendantWork: boolean; thisSessionWork: boolean }>
  }
  listPendingAsks: () => Promise<unknown[]>
  lastEnd: RoundEnd
  chain?: boolean | undefined
  shouldRun?: (() => FollowupGate | Promise<FollowupGate>) | undefined
}): Promise<'ran' | 'cleared' | 'skipped'> {
  const gate = async (): Promise<FollowupGate> => (await opts.shouldRun?.()) ?? 'run'
  if (opts.chain === true) return 'skipped'
  if ((await gate()) === 'detached') return 'skipped'
  if (opts.engine.liveTurnId() !== null) return 'skipped'
  if (opts.engine.whenTreeStop) await opts.engine.whenTreeStop()
  if (opts.engine.getFollowup() == null) return 'skipped'
  if (CLEAR_REASONS.has(opts.lastEnd.reason)) {
    await opts.engine.clearFollowup()
    return 'cleared'
  }
  if (!RUN_REASONS.has(opts.lastEnd.reason)) return 'skipped'
  if ((await opts.listPendingAsks()).length > 0) return 'skipped'
  // Everything may have changed during the awaits above.
  const before = await gate()
  if (before === 'detached') return 'skipped'
  const text = opts.engine.getFollowup()
  if (text == null) return 'skipped'
  try {
    await opts.engine.clearFollowup()
  } catch {
    return 'skipped'
  }
  if (before === 'cancelled') return 'cleared'
  const after = await gate()
  if (after === 'cancelled') return 'cleared'
  if (after === 'detached') {
    await opts.engine.setFollowup?.(text)
    return 'skipped'
  }
  opts.onStart?.(text)
  const gen = opts.engine.submitMessage({ text, turnPolicy: 'queue' })
  while (true) {
    const next = await gen.next()
    if (next.done) {
      opts.onEnd?.(next.value)
      return 'ran'
    }
    opts.onEvent?.(next.value)
  }
}

export async function runFollowupAfterSubmit(opts: FollowupObserver & {
  engine: {
    session: { lastEnd?: RoundEnd }
    submitMessage: SessionEngine['submitMessage']
    getFollowup: () => string | null
    clearFollowup: () => Promise<void>
    setFollowup?: SessionEngine['setFollowup']
    liveTurnId: () => string | null
    whenTreeStop?: () => Promise<{ descendantWork: boolean; thisSessionWork: boolean }>
  }
  store?: {
    listPendingAsks?: (sessionId: string) => Promise<unknown[]>
    listSessions?: (filter: { parentSessionId: string }) => Promise<Array<{ id: string }>>
  }
  sessionId: string
  beforeLastEnd: RoundEnd | undefined
  chain?: boolean | undefined
  shouldRun?: (() => FollowupGate | Promise<FollowupGate>) | undefined
}): Promise<'ran' | 'cleared' | 'skipped'> {
  const lastEnd = lastEndWrittenThisTurn(opts.beforeLastEnd, opts.engine.session.lastEnd)
  if (!lastEnd) return 'skipped'
  return maybeRunFollowup({
    engine: opts.engine,
    listPendingAsks: () => listOwnedPendingAsks(opts.store, opts.sessionId),
    lastEnd,
    chain: opts.chain,
    shouldRun: opts.shouldRun,
    onStart: opts.onStart,
    onEvent: opts.onEvent,
    onEnd: opts.onEnd,
  })
}
