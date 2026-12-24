import { saveToolResults } from './save-tool-results'
import { resolve } from 'node:path'
import { compactFailureNotice, runAutocompact, selectCompactSpan } from '../compact/prune'
import { mechanicalSummary } from '../compact/summarize'
import { loadLifecycleHooks } from '../hooks/lifecycle'
import { createFileHistory } from '../session/file-history'
import { createTaskRegistry } from '../tasks/registry'
import {
  SESSION_LOCK_RENEW_MS,
  PersistError,
  type Message,
  type PermissionMode,
  type QueryLoopOptions,
  type RoundEnd,
  type SessionEngine,
  type SessionEngineOptions,
  type SessionRecord,
  type SessionStore,
  type StreamEvent,
  type SystemPart,
  type ToolContext,
  type Turn,
  type UserOrToolBlock,
  type UserSubmitInput,
} from '../types'
import { abortTurn, DontAskPromptDismissed, isAbortError, runPrompt } from './abort'
import type { ResearchTurnEndReason } from '../research/types'
import { queryLoop } from './query-loop'
import { startsUserTurn } from './repair'
import { classifyToolOutcome } from './tool-outcome'
import { Verification } from './verification'
import { formatSettledOutput } from './format-output'
import {
  ABORTED_TEXT,
  denyText,
  executeFailedText,
  IGNORED_TEXT,
  INCOMPLETE_TEXT,
  makeToolMessage,
  parseFailedText,
  unknownToolText,
} from './pairing'
import { forgetReadsNotInTail, markReadPath, recordReadFile, stampReadMtime } from '../tools/read-files'
import type { TodoItem } from '../tools/todo'
import { lastUserText, maybeFinishRewindReset, rewindLastTurn, rewindToCheckpoint, type RewindResetResult } from '../session/rewind'
import {
  clearSessionJobError,
  maybeCommitJob,
  setSessionJobError,
  stampCheckpoint,
  stampTodoSnapshot,
} from '../session/job'
import { listDescendantSessionIds, listOwnedPendingAsks as listOwnedPendingAsksFromStore, writeFollowup } from '../session/followup'
import { getSessionWorktree } from '../tools/session-worktree'
import { projectSessionTodos } from '../tools/todo'
import { applyPermissionMode } from '../prompt/builder'
import { createMemoryStore } from '../session/memory-store'
import { untrustedProject, type ProjectTrust } from '../trust'
import { commandOrPath, loadPermissionRules, persistAllowAlways } from '../permissions/rules'
import { decidePermission, verifyExternalFileApproval } from '../permissions/pipeline'
import { isInTreePath } from '../permissions/modes'
import { isPendingAskAnswer, type PendingAsk, type PendingAskAnswer } from '../session/pending-asks'
import {
  BACKGROUND_REVIEW_PROMPT,
  backgroundReviewSession,
  filterBackgroundReviewTools,
  LEARN_NUDGE,
  MEMORY_NUDGE,
  shouldNudgeLearn,
  shouldNudgeMemory,
  shouldStartBackgroundReview,
} from '../review/fork'

const TITLE_MAX = 50

function restoreReadFilesFromMessages(turn: Turn, rows: Message[]): void {
  const paths = new Map<string, string>()
  for (const msg of rows) {
    if (msg.role === 'assistant') {
      for (const block of msg.blocks) {
        if (block.type !== 'tool_use' || block.name !== 'Read') continue
        const path = (block.input as { path?: unknown } | undefined)?.path
        if (typeof path === 'string' && path.length > 0) paths.set(block.id, path)
      }
    }
    if (msg.role === 'tool' && msg.ok) {
      const path = paths.get(msg.toolUseId)
      if (path === undefined) continue
      const resolved = msg.externalReadPath ?? resolve(turn.cwd, path)
      if (!msg.externalReadPath && !isInTreePath(turn.cwd, resolved)) continue
      if (msg.readMtimeMs !== undefined) recordReadFile(turn, resolved, msg.readMtimeMs)
      else markReadPath(turn, resolved)
    }
  }
}

function titleFromUserText(text: string): string | undefined {
  const first = text.split(/\r?\n/, 1)[0] ?? ''
  const line = first.replace(/\s+/g, ' ').trim()
  if (line === '') return undefined
  return line.length <= TITLE_MAX ? line : line.slice(0, TITLE_MAX)
}

function trailingUserIds(messages: Message[]): string[] {
  const lastOther = messages.findLastIndex((msg) => !startsUserTurn(msg))
  return messages.slice(lastOther + 1).map((msg) => msg.id)
}

function sessionTodosOf(session: { todos?: TodoItem[] }): TodoItem[] | undefined {
  return session.todos
}

function lastAssistant(messages: Message[]): Extract<Message, { role: 'assistant' }> | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role === 'assistant') return msg
  }
  return undefined
}

function isJobSuccessReason(reason: RoundEnd['reason']): boolean {
  return (
    reason === 'completed' ||
    reason === 'hook_stopped' ||
    reason === 'max_rounds' ||
    reason === 'context_full'
  )
}

function persistableLastEnd(end: RoundEnd): RoundEnd {
  if (end.reason === 'max_rounds') return { reason: 'max_rounds', round: end.round }
  if (
    end.reason === 'model_error' ||
    end.reason === 'rewind_pending' ||
    end.reason === 'persist_failed' ||
    end.reason === 'results_persist_failed'
  ) {
    return { reason: end.reason, error: String(end.error).slice(0, 500) }
  }
  return { reason: end.reason }
}

function collectResearch<T>(record: () => T): T | undefined {
  try {
    return record()
  } catch {
    // Research recording is best effort and must not affect chat.
    return undefined
  }
}

export async function createSessionEngine(opts: SessionEngineOptions): Promise<SessionEngine> {
  const session = { ...opts.session }
  const projectTrust = opts.projectTrust ?? untrustedProject(session.cwd)
  let startupNotice = opts.startupNotice
  const research = session.parentSessionId === undefined ? opts.research : undefined
  let messages: Message[] = opts.messages ? [...opts.messages] : []
  let liveTurn: Turn | null = null
  const liveTurnIdleWaiters: Array<() => void> = []
  let clearTail: Promise<void> = Promise.resolve()
  let compactQueued = false
  let system = opts.system
  let model = opts.model
  let provider = opts.provider
  const tasks = createTaskRegistry()
  const fileHistory = opts.fileHistory ?? createFileHistory(session.id)
  const ownsHistoryTurn = opts.fileHistory === undefined || opts.fileHistoryOwnsTurn === true
  const steering: string[] = []
  let drainQueued = opts.drainQueued
  const injectedAgentsDirs = new Set<string>()
  let closed = false
  let sessionStartDone = false
  let userTurns = 0
  let learnDue = false
  const requestHints = new Map<string, string>()
  let cancelBackgroundReview: (() => void) | undefined
  let replayAbort: AbortController | undefined
  let dontAsk = new AbortController()

  // What an interrupted rewind did outside a call that shows its notice.
  let unseenRewindNotice: string | undefined
  let unseenNotice: string | undefined

  async function finishRewind(): Promise<RewindResetResult> {
    const finished = await maybeFinishRewindReset({ session, store: opts.store, messages, trust: projectTrust })
    if (finished.ran && (!finished.ok || finished.savedRef !== undefined)) unseenRewindNotice = finished.notice
    return finished
  }

  function dontAskSignal(): AbortSignal {
    if ((liveTurn?.permissionMode ?? session.permissionMode) !== 'dontAsk' && dontAsk.signal.aborted) {
      dontAsk = new AbortController()
    }
    return dontAsk.signal
  }
  const applyFlights = new Map<string, Promise<unknown>>()
  // Approvals can settle before the resumed turn starts.
  let verification = opts.sharedVerification ?? new Verification()
  const executedAsks = new Set<string>()
  const claimedAsks = new Set<string>()
  const childEngines = new Map<string, SessionEngine>()
  type TreeStopResult = { descendantWork: boolean; thisSessionWork: boolean }
  let treeStopFlight: Promise<TreeStopResult> | undefined
  let treeStopRequested = false
  let treeStopAbortedLiveChild = false
  let leftoverFlightRequested = false
  let instructionFiles = opts.instructionFiles ?? 'both'

  function registerChildEngine(engine: SessionEngine): () => void {
    const id = engine.session.id
    childEngines.set(id, engine)
    return () => {
      if (childEngines.get(id) === engine) childEngines.delete(id)
    }
  }

  function claimAsk(callId: string): boolean {
    if (claimedAsks.has(callId) || executedAsks.has(callId)) return false
    claimedAsks.add(callId)
    return true
  }

  function setLiveTurn(next: Turn | null): void {
    liveTurn = next
    if (next !== null) return
    const waiters = liveTurnIdleWaiters.splice(0)
    for (const waiter of waiters) waiter()
  }

  function waitForIdleTurn(): Promise<void> {
    if (liveTurn === null) return Promise.resolve()
    return new Promise((resolve) => {
      liveTurnIdleWaiters.push(resolve)
    })
  }
  const lifecycle = opts.bare
    ? { run: async () => undefined }
    : loadLifecycleHooks(session.cwd, projectTrust)

  async function persistSettledTool(
    row: Extract<Message, { role: 'tool' }>,
    targetSessionId = session.id,
  ): Promise<void> {
    await saveToolResults(opts.store, targetSessionId, [row])
    if (targetSessionId !== session.id) return
    messages = [...messages, row]
    if (liveTurn) liveTurn.messages = [...liveTurn.messages, row]
  }

  async function dropPendingAsk(callId: string): Promise<void> {
    try {
      await opts.store.deletePendingAsk(callId)
    } catch {
      // persist already won; a later apply deletes the leftover row
    }
  }

  function hasToolResult(callId: string, rows: Message[]): boolean {
    return rows.some((msg) => msg.role === 'tool' && msg.toolUseId === callId)
  }

  async function isCallPaired(callId: string, targetSessionId = session.id): Promise<boolean> {
    if (targetSessionId === session.id && hasToolResult(callId, messages)) return true
    if (opts.store.loadMessages === undefined) return false
    try {
      return hasToolResult(callId, await opts.store.loadMessages(targetSessionId))
    } catch {
      return false
    }
  }

  async function listOwnedPendingAsks(): Promise<PendingAsk[]> {
    return (await listOwnedPendingAsksFromStore(opts.store, session.id)) as PendingAsk[]
  }

  async function persistBeforeDropAsk(row: PendingAsk): Promise<boolean> {
    if (!(await isCallPaired(row.callId, row.sessionId))) {
      try {
        await persistSettledTool(makeToolMessage(row.callId, false, ABORTED_TEXT), row.sessionId)
      } catch {
        return true
      }
    }
    try {
      await opts.store.deletePendingAsk(row.callId)
      return false
    } catch {
      return true
    }
  }

  async function waitRegisteredChildrenIdle(): Promise<void> {
    for (let i = 0; i < 200; i++) {
      let busy = false
      for (const child of childEngines.values()) {
        if (child.liveTurnId() !== null) {
          busy = true
          break
        }
      }
      if (!busy) return
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  async function runTreeStopPass(abortedLiveChild: boolean): Promise<{ descendantWork: boolean }> {
    await waitRegisteredChildrenIdle()
    let attemptedAsk = false
    const ids = await listDescendantSessionIds(opts.store, session.id)
    for (const id of ids) {
      const child = childEngines.get(id)
      if (child && child.liveTurnId() !== null) continue
      const rows = await opts.store.listPendingAsks(id)
      for (const row of rows) {
        attemptedAsk = true
        try {
          await persistBeforeDropAsk(row)
        } catch {
          // continue other descendant rows
        }
      }
    }
    return { descendantWork: abortedLiveChild || attemptedAsk }
  }

  function startTreeStopFlight(abortedLiveChild: boolean): void {
    treeStopRequested = true
    treeStopAbortedLiveChild = treeStopAbortedLiveChild || abortedLiveChild
  }

  function startThisSessionLeftoverFlight(): void {
    leftoverFlightRequested = true
  }

  async function runThisSessionLeftoverPass(): Promise<{ thisSessionWork: boolean }> {
    let attempted = false
    const rows = await opts.store.listPendingAsks(session.id)
    for (const row of rows) {
      attempted = true
      try {
        await persistBeforeDropAsk(row)
      } catch {
        // continue other this-session rows
      }
    }
    return { thisSessionWork: attempted }
  }

  function whenTreeStop(): Promise<TreeStopResult> {
    const needTree = treeStopRequested
    const abortedLiveChild = treeStopAbortedLiveChild
    const needLeftover = leftoverFlightRequested
    if (needTree) {
      treeStopRequested = false
      treeStopAbortedLiveChild = false
    }
    if (needLeftover) leftoverFlightRequested = false
    if (!needTree && !needLeftover) {
      return treeStopFlight ?? Promise.resolve({ descendantWork: false, thisSessionWork: false })
    }
    const prev = treeStopFlight
    const pass = (async () => {
      const prior = prev ? await prev : { descendantWork: false, thisSessionWork: false }
      let descendantWork = prior.descendantWork
      let thisSessionWork = prior.thisSessionWork
      try {
        if (needTree) {
          const next = await runTreeStopPass(abortedLiveChild)
          descendantWork = descendantWork || next.descendantWork
        }
        if (needLeftover) {
          const next = await runThisSessionLeftoverPass()
          thisSessionWork = thisSessionWork || next.thisSessionWork
        }
      } catch {
        descendantWork = descendantWork || (needTree && abortedLiveChild)
        thisSessionWork = thisSessionWork || needLeftover
      }
      return { descendantWork, thisSessionWork }
    })()
    treeStopFlight = pass
    return pass
  }

  async function hasUnpairedChildAsk(): Promise<boolean> {
    const children = opts.store.listSessions
      ? await opts.store.listSessions({ parentSessionId: session.id })
      : []
    for (const child of children) {
      for (const row of await opts.store.listPendingAsks(child.id)) {
        if (!(await isCallPaired(row.callId, child.id))) return true
      }
    }
    return false
  }

  function wipedSessionRecord(generation: number): SessionRecord {
    const next: SessionRecord = {
      id: session.id,
      createdAt: session.createdAt,
      updatedAt: Date.now(),
      cwd: session.cwd,
      model: session.model,
      permissionMode: session.permissionMode,
      compactGeneration: generation,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      funding: session.funding,
      todos: [],
    }
    if (session.prePlanMode !== undefined) next.prePlanMode = session.prePlanMode
    if (session.parentSessionId !== undefined) next.parentSessionId = session.parentSessionId
    if (session.job !== undefined) next.job = session.job
    if (session.jobAutoCommit === true) next.jobAutoCommit = true
    return next
  }

  function assignWipedSession(next: SessionRecord): void {
    session.updatedAt = next.updatedAt
    session.compactGeneration = next.compactGeneration
    session.usage = next.usage
    if (next.todos !== undefined) session.todos = next.todos
    else delete session.todos
    delete session.title
    delete session.followup
    delete session.lastEnd
    delete session.jobError
  }

  async function resolveAskTarget(callId: string): Promise<
    | { status: 'unmatched' }
    | { status: 'paired' }
    | {
        status: 'open'
        row: PendingAsk
        sessionId: string
        messages: Message[]
        cwd: string
        permissionMode: PermissionMode
        prePlanMode?: PermissionMode
      }
  > {
    const row = await opts.store.getPendingAsk(callId)
    if (!row) {
      if (await isCallPaired(callId)) return { status: 'paired' }
      return { status: 'unmatched' }
    }
    if (row.sessionId === session.id) {
      if (await isCallPaired(callId, session.id)) {
        await dropPendingAsk(callId)
        return { status: 'paired' }
      }
      return {
        status: 'open',
        row,
        sessionId: session.id,
        messages,
        cwd: session.cwd,
        permissionMode: session.permissionMode,
        ...(session.prePlanMode !== undefined ? { prePlanMode: session.prePlanMode } : {}),
      }
    }
    const descendants = new Set(await listDescendantSessionIds(opts.store, session.id))
    if (!descendants.has(row.sessionId)) return { status: 'unmatched' }
    let child: Awaited<ReturnType<SessionStore['loadSession']>>
    try {
      child = await opts.store.loadSession(row.sessionId)
    } catch {
      return { status: 'unmatched' }
    }
    if (await isCallPaired(callId, row.sessionId)) {
      await dropPendingAsk(callId)
      return { status: 'paired' }
    }
    return {
      status: 'open',
      row,
      sessionId: row.sessionId,
      messages: child.messages,
      cwd: child.session.cwd,
      permissionMode: child.session.permissionMode,
      ...(child.session.prePlanMode !== undefined
        ? { prePlanMode: child.session.prePlanMode }
        : {}),
    }
  }

  async function applyAskAnswerOnce(
    callId: string,
    answer: PendingAskAnswer,
  ): Promise<'matched' | 'unmatched'> {
    const target = await resolveAskTarget(callId)
    if (target.status === 'unmatched') return 'unmatched'
    if (target.status === 'paired') return 'matched'

    const { row } = target
    if (executedAsks.has(callId)) {
      try {
        await persistSettledTool(makeToolMessage(callId, false, INCOMPLETE_TEXT), target.sessionId)
      } catch {
        // already executed; pairing is best-effort
      }
      await dropPendingAsk(callId)
      return 'matched'
    }

    if (!isPendingAskAnswer(answer as string)) return 'unmatched'

    if (!claimAsk(callId)) return 'matched'

    if (answer === 'deny') {
      await persistSettledTool(makeToolMessage(callId, false, denyText(row.message)), target.sessionId)
      await dropPendingAsk(callId)
      return 'matched'
    }

    if (answer === 'ignored') {
      try {
        await persistSettledTool(makeToolMessage(callId, false, IGNORED_TEXT), target.sessionId)
      } catch (error) {
        claimedAsks.delete(callId)
        throw error
      }
      await dropPendingAsk(callId)
      return 'matched'
    }

    if (answer === 'allow_always' && !row.externalFiles) {
      const scope = row.saveAs ?? 'session'
      try {
        await persistAllowAlways({
          store: opts.store,
          sessionId: target.sessionId,
          cwd: target.cwd,
          trust: projectTrust,
          scope,
          tool: row.tool,
          spec: commandOrPath(row.input) ?? {},
        })
      } catch (error) {
        if (scope === 'session' || !(error instanceof Error)) throw error
        // The user approved this call; only the file with the rules could not be written.
        unseenNotice = error.message
      }
    }

    const tool = opts.tools.find((item) => item.name === row.tool)
    if (!tool) {
      await persistSettledTool(makeToolMessage(callId, false, unknownToolText(row.tool)), target.sessionId)
      await dropPendingAsk(callId)
      return 'matched'
    }

    const parsed = tool.parse(row.input)
    if (!parsed.ok) {
      await persistSettledTool(
        makeToolMessage(callId, false, parseFailedText(parsed.message)),
        target.sessionId,
      )
      await dropPendingAsk(callId)
      return 'matched'
    }

    const turn: Turn = {
      id: crypto.randomUUID(),
      sessionId: target.sessionId,
      messages: target.messages,
      round: 0,
      maxRounds: opts.maxRounds,
      graceUsed: false,
      abort: new AbortController(),
      permissionMode: target.permissionMode,
      projectTrust,
      ...(opts.interactiveDontAsk ? { interactiveDontAsk: true } : {}),
      usage: { ...session.usage },
      compactGeneration: session.compactGeneration,
      funding: session.funding,
      cwd: target.cwd,
      terminalBackend: opts.terminalBackend ?? 'local',
      model: session.model,
      readFiles:
        liveTurn && target.sessionId === session.id ? new Set(liveTurn.readFiles) : new Set(),
      readFileMtimes:
        liveTurn && target.sessionId === session.id && liveTurn.readFileMtimes
          ? new Map(liveTurn.readFileMtimes)
          : new Map(),
    }
    if (target.prePlanMode !== undefined) turn.prePlanMode = target.prePlanMode
    const extras = opts.additionalDirectories
    if (extras !== undefined && extras.length > 0) {
      turn.additionalDirectories = [...extras]
    }
    const worktree = getSessionWorktree(target.sessionId)
    if (worktree) turn.projectCwd = worktree.originalCwd
    if (!liveTurn || target.sessionId !== session.id) {
      restoreReadFilesFromMessages(turn, target.messages)
    }
    const ctx: ToolContext = {
      turn,
      signal: turn.abort.signal,
      onProgress: () => {},
      store: opts.store,
      tasks,
      fileHistory,
      registerChildEngine,
      instructionFiles,
    }
    if (target.sessionId === session.id) ctx.session = session

    let toolRow: Extract<Message, { role: 'tool' }>
    try {
      if (row.externalFiles) {
        const decision = await decidePermission({
          tool, name: row.tool, input: parsed.value, ctx, mode: turn.permissionMode,
          rules: await loadPermissionRules({ cwd: turn.projectCwd ?? turn.cwd, trust: projectTrust, store: opts.store, sessionId: target.sessionId }),
          ...(opts.hooks ? { hooks: opts.hooks } : {}),
        })
        verifyExternalFileApproval(decision, row.externalFiles)
        ctx.externalFiles = row.externalFiles
      }
      if (ownsHistoryTurn && liveTurn === null) {
        const last = messages.findLast(startsUserTurn)
        fileHistory.continueTurn?.(last ? [last.id] : [])
      }
      const output = await tool.execute(parsed.value, ctx)
      const formatted = formatSettledOutput(tool, output)
      const result = classifyToolOutcome(row.tool, parsed.value, output, ctx.signal)
      if (target.cwd === session.cwd) verification.record(row.tool, parsed.value, result)
      toolRow = makeToolMessage(callId, result.ok, formatted.content, formatted.persistPath)
      if (result.ok) stampReadMtime(ctx, row.tool, parsed.value, toolRow)
    } catch (error) {
      const text = executeFailedText(error instanceof Error ? error.message : String(error))
      toolRow = makeToolMessage(callId, false, text)
    }
    executedAsks.add(callId)
    try {
      await persistSettledTool(toolRow, target.sessionId)
    } catch (first) {
      const incomplete = makeToolMessage(callId, false, INCOMPLETE_TEXT)
      try {
        await persistSettledTool(incomplete, target.sessionId)
      } catch {
        throw first
      }
    }
    await dropPendingAsk(callId)
    return 'matched'
  }

  function applyAskAnswer(
    callId: string,
    answer: PendingAskAnswer,
  ): Promise<'matched' | 'unmatched'> {
    const existing = applyFlights.get(callId)
    let task: Promise<'matched' | 'unmatched'> | undefined
    task = (async () => {
      try {
        if (existing) {
          try {
            await existing
          } catch {
            // prior flight owns its error
          }
        }
        return await applyAskAnswerOnce(callId, answer)
      } finally {
        if (applyFlights.get(callId) === task) applyFlights.delete(callId)
      }
    })()
    applyFlights.set(callId, task)
    return task
  }

  async function runCompactNow(): Promise<void> {
    const source = liveTurn?.messages ?? messages
    const { middle } = await selectCompactSpan({
      messages: source,
      protectLastMessages: opts.compact.protectLastMessages,
      store: opts.store,
      sessionId: session.id,
    })
    if (middle.length === 0) return

    const todos = sessionTodosOf(session)
    const result = await runAutocompact({
      messages: source,
      compact: opts.compact,
      model,
      store: opts.store,
      sessionId: session.id,
      generation: liveTurn?.compactGeneration ?? session.compactGeneration,
      cwd: liveTurn?.projectCwd ?? liveTurn?.cwd ?? session.cwd,
      readCwd: liveTurn?.cwd ?? session.cwd,
      ...(todos !== undefined ? { todos } : {}),
      ...(opts.compact.llmSummarize
        ? {
            provider,
            signal: liveTurn?.abort.signal ?? new AbortController().signal,
          }
        : { summary: mechanicalSummary(middle) }),
    })
    messages = result.messages
    if (liveTurn) {
      liveTurn.messages = result.messages
      forgetReadsNotInTail(liveTurn, result.messages)
      liveTurn.compactGeneration = result.generation
    }
    session.compactGeneration = result.generation
    session.updatedAt = Date.now()
    await opts.store.upsertSession(session)
  }

  /** Runs a `/compact` asked for during the turn. A failure is a notice, not an error of that turn. */
  async function runQueuedCompact(): Promise<void> {
    if (!compactQueued) return
    compactQueued = false
    try {
      await runCompactNow()
    } catch (error) {
      unseenNotice = compactFailureNotice(error)
    }
  }

  function* queuedNotice(): Generator<StreamEvent, void> {
    if (unseenNotice === undefined) return
    const message = unseenNotice
    unseenNotice = undefined
    yield { type: 'status', message, level: 'warning' }
  }

  async function* replayPendingAsks(): AsyncGenerator<StreamEvent, void> {
    const replay = new AbortController()
    replayAbort = replay
    try {
      for (const row of await listOwnedPendingAsks()) {
        if ((liveTurn?.permissionMode ?? session.permissionMode) === 'dontAsk') {
          await applyAskAnswer(row.callId, 'ignored')
          continue
        }
        const event: Extract<StreamEvent, { type: 'permission_ask' }> = {
          type: 'permission_ask',
          id: row.callId,
          tool: row.tool,
          input: row.input,
          message: row.message,
        }
        if (row.saveAs !== undefined) event.saveAs = row.saveAs
        if (row.externalFiles) event.allowOnce = true
        if (row.sessionId !== session.id) event.childSessionId = row.sessionId
        else if (session.parentSessionId !== undefined) event.childSessionId = session.id
        const dismiss = dontAskSignal()
        yield event
        try {
          const answer = await runPrompt(replay.signal, dismiss, (signal) => opts.askUser(event, signal))
          await applyAskAnswer(row.callId, answer)
        } catch (error) {
          if (!(error instanceof DontAskPromptDismissed)) throw error
          await applyAskAnswer(row.callId, 'ignored')
        }
      }
    } finally {
      replayAbort = undefined
    }
  }

  const engine: SessionEngine = {
    get session() {
      return session
    },
    get tasks() {
      return tasks
    },
    get fileHistory() {
      return fileHistory
    },

    applyAskAnswer,
    replayPendingAsks,

    enqueueSteer(text: string) {
      const trimmed = text.trim()
      if (trimmed !== '') steering.push(trimmed)
    },

    drainSteering() {
      return steering.splice(0)
    },

    bindDrainQueued(fn) {
      drainQueued = fn
    },

    async rewindLast() {
      const finished = await this.maybeFinishRewindReset()
      if (finished.ran) {
        unseenRewindNotice = undefined
        return finished.ok
          ? { ok: true, notice: finished.notice ?? 'nothing to rewind' }
          : { ok: false, notice: finished.notice ?? 'rewind reset failed' }
      }
      await this.whenTreeStop()
      const pending = await listOwnedPendingAsks()
      for (const row of pending) {
        if (!(await isCallPaired(row.callId, row.sessionId))) {
          return { ok: false, notice: 'pending permission ask' }
        }
      }
      const droppedText = lastUserText(messages)
      const priorLen = messages.length
      if (liveTurn) {
        return { ok: false, notice: 'a turn is in progress' }
      }
      if (tasks.list().some((task) => task.status === 'running' && task.type === 'agent')) {
        return { ok: false, notice: 'a turn is in progress' }
      }
      if (session.job) {
        const result = await rewindToCheckpoint({
          session,
          messages,
          store: opts.store,
          trust: projectTrust,
        })
        messages = result.messages
        return {
          ok: result.ok,
          notice: result.notice,
          ...(droppedText !== undefined && (result.ok || messages.length < priorLen)
            ? { droppedText }
            : {}),
        }
      }
      const result = await rewindLastTurn({
        fileHistory,
        messages,
        store: opts.store,
        sessionId: session.id,
        generation: session.compactGeneration,
        session,
      })
      messages = result.messages
      return {
        ok: result.ok,
        notice: result.notice,
        ...(droppedText !== undefined && (result.ok || messages.length < priorLen)
          ? { droppedText }
          : {}),
      }
    },

    async branchAt(messageId: string) {
      const finished = await this.maybeFinishRewindReset()
      if (finished.ran) {
        unseenRewindNotice = undefined
        return finished.ok
          ? { ok: true as const, notice: finished.notice ?? 'nothing to rewind' }
          : { ok: false as const, notice: finished.notice ?? 'rewind reset failed' }
      }
      await this.whenTreeStop()
      const pending = await listOwnedPendingAsks()
      for (const row of pending) {
        if (!(await isCallPaired(row.callId, row.sessionId))) {
          return { ok: false as const, notice: 'pending permission ask' }
        }
      }
      if (liveTurn) return { ok: false as const, notice: 'a turn is in progress' }
      if (tasks.list().some((task) => task.status === 'running' && task.type === 'agent')) {
        return { ok: false as const, notice: 'a turn is in progress' }
      }
      try {
        const path = await opts.store.branchAt(session.id, messageId)
        messages = path
        return { ok: true as const, messages: path }
      } catch (error) {
        if (error instanceof PersistError && error.message === 'message is not on this session') {
          return { ok: false as const, notice: 'message is not on this session' }
        }
        return { ok: false as const, notice: 'branch persist failed' }
      }
    },

    maybeFinishRewindReset() {
      if (liveTurn !== null) return Promise.resolve({ ran: false, ok: true })
      return finishRewind()
    },

    async clearKeepId() {
      const prev = clearTail
      let release!: () => void
      clearTail = new Promise<void>((resolve) => {
        release = resolve
      })
      try {
        await prev
        if (closed) return { ok: false as const, notice: 'session closed' }
        if (await hasUnpairedChildAsk()) {
          return { ok: false as const, notice: 'pending permission ask' }
        }
        if (liveTurn !== null) {
          this.abort('cancel')
          await waitForIdleTurn()
        }
        if (await hasUnpairedChildAsk()) {
          return { ok: false as const, notice: 'pending permission ask' }
        }
        let ids: string[]
        try {
          ids = await opts.store.listActiveMessageIds(session.id)
        } catch {
          return { ok: false as const, notice: 'clear persist failed' }
        }
        const generation = ids.length > 0 ? session.compactGeneration + 1 : session.compactGeneration
        const next = wipedSessionRecord(generation)
        try {
          await opts.store.clearConversation({
            session: next,
            inactivatedIds: ids,
            generation,
          })
        } catch {
          return { ok: false as const, notice: 'clear persist failed' }
        }
        messages = []
        assignWipedSession(next)
        fileHistory.reset()
        steering.splice(0)
        userTurns = 0
        learnDue = false
        requestHints.clear()
        let notice = 'session cleared'
        try {
          research?.clearSession(session.id)
        } catch {
          notice += '; research record cleanup failed, retry /clear'
        }
        const root = getSessionWorktree(session.id)?.originalCwd ?? session.cwd
        try {
          projectSessionTodos(root, [])
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          notice += `; todo.json write failed: ${detail}`
        }
        return { ok: true as const, notice }
      } finally {
        release()
      }
    },

    async *submitMessage(input: UserSubmitInput): AsyncGenerator<StreamEvent, RoundEnd> {
      const { text, blocks } = userSubmitToBlocks(input)
      if (blocks.every((block) => block.type === 'text' && block.text.trim() === '')) {
        yield { type: 'status', message: 'empty prompt; nothing was sent', level: 'warning' }
        return { reason: 'completed' as const }
      }
      if (startupNotice !== undefined) {
        yield { type: 'status', message: startupNotice, level: 'warning' }
        startupNotice = undefined
      }
      cancelBackgroundReview?.()
      cancelBackgroundReview = undefined
      const lock = opts.sessionLock
      if (lock) {
        await opts.store.renewSessionLock(session.id, lock.holderId, lock.ttlMs)
      }
      const stopLockRenew = lock ? startLockRenew(opts.store, session.id, lock) : undefined
      try {
      const rewound = await finishRewind()
      if (!rewound.ok) {
        // A turn could commit work that the reset, once it succeeds, would drop.
        unseenRewindNotice = undefined
        const worktree = session.job?.worktreePath ?? session.cwd
        const message = `${rewound.notice ?? 'rewind reset failed'}\nThis prompt was not run and is not in the conversation. Fix the cause in ${worktree}, then send it again: every prompt retries the reset first. Or continue in a new session.`
        yield { type: 'status', message, level: 'warning' }
        return { reason: 'rewind_pending' as const, error: message }
      }
      if (unseenRewindNotice !== undefined) {
        yield { type: 'status', message: unseenRewindNotice, level: 'warning' }
        unseenRewindNotice = undefined
      }
      yield* queuedNotice()
      await whenTreeStop()
      const pending = await listOwnedPendingAsks()
      const unpaired: PendingAsk[] = []
      for (const row of pending) {
        if (await isCallPaired(row.callId, row.sessionId)) {
          await dropPendingAsk(row.callId)
          continue
        }
        unpaired.push(row)
      }
      if (unpaired.length > 0) {
        if (liveTurn !== null) {
          yield { type: 'status', message: 'pending permission ask' }
          return { reason: 'completed' as const }
        }
        for (const row of unpaired) {
          let status: 'matched' | 'unmatched'
          try {
            status = await applyAskAnswer(row.callId, 'ignored')
          } catch {
            yield { type: 'status', message: 'pending permission ask' }
            return { reason: 'completed' as const }
          }
          if (status === 'unmatched') continue
          if (!(await isCallPaired(row.callId, row.sessionId))) {
            yield { type: 'status', message: 'pending permission ask' }
            return { reason: 'completed' as const }
          }
        }
      }
      if (!sessionStartDone) {
        sessionStartDone = true
        await lifecycle.run('SessionStart', { sessionId: session.id, cwd: session.cwd })
      }
      const blocked = await lifecycle.run('UserPromptSubmit', { text })
      if (blocked?.preventContinuation === true) {
        yield { type: 'status', message: blocked.message ?? 'stopped by hook' }
        const stop = await lifecycle.run('Stop', { sessionId: session.id, reason: 'completed' })
        if (stop?.message) yield { type: 'status', message: stop.message }
        if (stop?.preventContinuation === true) {
          session.lastEnd = { reason: 'hook_stopped' }
          session.updatedAt = Date.now()
          await opts.store.upsertSession(session)
          return { reason: 'hook_stopped' as const }
        }
        return { reason: 'completed' as const }
      }
      const userMsg: Extract<Message, { role: 'user' }> = {
        id: crypto.randomUUID(),
        role: 'user',
        blocks,
        createdAt: Date.now(),
      }
      // Role repair merges a run of user messages into its first one, so dropping
      // any of them drops this turn.
      const turnMessageIds = [...trailingUserIds(messages), userMsg.id]
      messages = [...messages, userMsg]
      if (ownsHistoryTurn) fileHistory.beginTurn(turnMessageIds)

      const turn: Turn = {
        id: crypto.randomUUID(),
        sessionId: session.id,
        messages,
        round: 0,
        maxRounds: opts.maxRounds,
        graceUsed: false,
        abort: new AbortController(),
        permissionMode: session.permissionMode,
        ...(opts.interactiveDontAsk ? { interactiveDontAsk: true } : {}),
        projectTrust,
        usage: { ...session.usage },
        compactGeneration: session.compactGeneration,
        funding: session.funding,
        cwd: session.cwd,
        terminalBackend: opts.terminalBackend ?? 'local',
        model: session.model,
        readFiles: new Set(),
        readFileMtimes: new Map(),
        injectedAgentsDirs,
      }
      const extras = opts.additionalDirectories
      if (extras !== undefined && extras.length > 0) {
        turn.additionalDirectories = [...extras]
      }
      const worktree = getSessionWorktree(session.id)
      if (worktree) turn.projectCwd = worktree.originalCwd
      if (session.prePlanMode !== undefined) turn.prePlanMode = session.prePlanMode
      setLiveTurn(turn)

      const notices = await opts.store.drainAgentMail(session.id)
      if (notices.length > 0) {
        const mailboxText = mergeMailboxNotices(notices, text)
        const first = userMsg.blocks[0]
        if (first && first.type === 'text') first.text = mailboxText
        else userMsg.blocks.unshift({ type: 'text', text: mailboxText })
      }

      try {
        await opts.store.persistUser(session.id, userMsg)
      } catch (error) {
        for (const notice of notices) {
          try {
            await opts.store.enqueueAgentMail(session.id, notice)
          } catch {
            // keep the persist error
          }
        }
        messages = messages.slice(0, -1)
        setLiveTurn(null)
        if (ownsHistoryTurn) fileHistory.endTurn()
        await runQueuedCompact()
        throw error
      }

      const researchTurn = research && collectResearch(() => research.startTurn({
        sessionId: session.id,
        turnId: turn.id,
        requestMessageId: userMsg.id,
        startedAt: userMsg.createdAt,
      }))
      let researchEnd: ResearchTurnEndReason | undefined
      let finished: RoundEnd

      try {
        if (session.title === undefined || session.title === '') {
          const title = titleFromUserText(text)
          if (title !== undefined) {
            session.title = title
            session.updatedAt = Date.now()
            await opts.store.upsertSession(session)
          }
        }
        const loopOpts: QueryLoopOptions = {
          turn,
          tools: opts.tools,
          provider,
          store: opts.store,
          compact: opts.compact,
          model,
          getSystem: () => system,
          dontAskSignal,
          askUser: async (event, signal) => {
            const answer = await opts.askUser(event, signal)
            if (signal.aborted) return 'ignored'
            if (answer === 'allow' || answer === 'allow_always') claimAsk(event.id)
            return answer
          },
        }
        if (research && researchTurn) {
          loopOpts.research = {
            modelAttempt: (event) => { collectResearch(() => research.modelAttempt(researchTurn, event)) },
            toolResult: (event) => { collectResearch(() => research.toolResult(researchTurn, event)) },
          }
        }
        if (session.parentSessionId !== undefined) loopOpts.parentSessionId = session.parentSessionId
        if (system !== undefined) loopOpts.system = system
        if (opts.hooks !== undefined) loopOpts.hooks = opts.hooks
        loopOpts.tasks = tasks
        loopOpts.fileHistory = fileHistory
        loopOpts.drainSteering = () => steering.splice(0)
        loopOpts.drainQueued = () => drainQueued?.()
        loopOpts.lifecycle = lifecycle
        if (opts.fallbackModel !== undefined) loopOpts.fallbackModel = opts.fallbackModel
        if (opts.modelResolver !== undefined) loopOpts.modelResolver = opts.modelResolver
        if (opts.jsonSchema !== undefined) loopOpts.jsonSchema = opts.jsonSchema
        loopOpts.sharedVerification = verification
        if (opts.verifyOnStop === true) loopOpts.verifyOnStop = true
        if (opts.refreshTools !== undefined) loopOpts.refreshTools = opts.refreshTools
        loopOpts.registerChildEngine = registerChildEngine
        loopOpts.instructionFiles = instructionFiles
        loopOpts.session = session
        const todos = sessionTodosOf(session)
        if (todos !== undefined) loopOpts.todos = todos
        userTurns += 1
        const reminders: string[] = []
        if (learnDue) reminders.push(LEARN_NUDGE)
        if (shouldNudgeMemory(userTurns)) reminders.push(MEMORY_NUDGE)
        learnDue = false
        // Role repair keeps the first id of a run of prompts.
        const firstId = turnMessageIds[0]
        if (reminders.length > 0 && firstId !== undefined) requestHints.set(firstId, reminders.join('\n'))
        loopOpts.requestHints = requestHints
        const end = yield* queryLoop(loopOpts)
        if (end.reason === 'cancelled') {
          const leftover = await opts.store.listPendingAsks(session.id)
          let remaining = false
          for (const row of leftover) {
            try {
              if (await persistBeforeDropAsk(row)) remaining = true
            } catch {
              remaining = true
            }
          }
          await whenTreeStop()
          if (!remaining) {
            for (const row of await listOwnedPendingAsks()) {
              if (!(await isCallPaired(row.callId, row.sessionId))) remaining = true
            }
          }
          if (remaining) {
            yield { type: 'status', message: 'cancelled, ask still pending' }
          }
        }
        if (end.reason === 'aborted') {
          await whenTreeStop()
        }
        messages = turn.messages
        if (end.reason === 'completed' && shouldNudgeLearn(turn.round)) learnDue = true
        session.usage = turn.usage
        session.compactGeneration = turn.compactGeneration
        session.permissionMode = turn.permissionMode
        if (turn.prePlanMode !== undefined) session.prePlanMode = turn.prePlanMode
        session.cwd = turn.cwd
        session.lastEnd = persistableLastEnd(end)
        if (session.job && end.reason === 'completed') clearSessionJobError(session)
        session.updatedAt = Date.now()
        await opts.store.upsertSession(session)
        if (
          session.job &&
          isJobSuccessReason(end.reason) &&
          (await opts.store.listPendingAsks(session.id)).length === 0
        ) {
          if (session.jobAutoCommit === true && end.reason === 'completed') {
            const result = maybeCommitJob({
              job: session.job,
              turnId: turn.id,
              cwd: session.job.worktreePath,
              trust: projectTrust,
            })
            if (result.notice) yield { type: 'status', message: result.notice }
            if (result.notice && !result.committed) {
              setSessionJobError(session, result.notice)
              session.updatedAt = Date.now()
              await opts.store.upsertSession(session)
            } else if (result.committed) {
              clearSessionJobError(session)
              session.updatedAt = Date.now()
              await opts.store.upsertSession(session)
            }
          }
          const asst = lastAssistant(turn.messages)
          if (asst) {
            stampCheckpoint(asst, session.job, session.todos, session.job.worktreePath, projectTrust)
            if (asst.checkpoint) {
              try {
                if (asst.blocks.some((block) => block.type === 'tool_use')) {
                  await opts.store.persistToolCalls(session.id, asst)
                } else {
                  await opts.store.persistAssistant(session.id, asst)
                }
              } catch {
                // checkpoint persist must not fail the turn
              }
            }
          }
        }
        if (
          !session.job &&
          isJobSuccessReason(end.reason) &&
          (await opts.store.listPendingAsks(session.id)).length === 0
        ) {
          const asst = lastAssistant(turn.messages)
          if (asst) {
            stampTodoSnapshot(asst, session.todos)
            try {
              if (asst.blocks.some((block) => block.type === 'tool_use')) {
                await opts.store.persistToolCalls(session.id, asst)
              } else {
                await opts.store.persistAssistant(session.id, asst)
              }
            } catch {
              // todo snapshot persist must not fail the turn
            }
          }
        }
        if (end.reason === 'context_full') {
          const stop = await lifecycle.run('Stop', { sessionId: session.id, reason: end.reason })
          if (stop?.message) yield { type: 'status', message: stop.message }
        }
        if (
          shouldStartBackgroundReview({
            ...(opts.backgroundReview !== undefined ? { enabled: opts.backgroundReview } : {}),
            reason: end.reason,
            funding: session.funding,
            permissionMode: session.permissionMode,
          })
        ) {
          cancelBackgroundReview = startDetachedReview({
            provider,
            parentSession: session,
            messages,
            system,
            tools: opts.tools,
            compact: opts.compact,
            model,
            instructionFiles,
            projectTrust,
          })
        }
        researchEnd = end.reason
        finished = end
      } catch (error) {
        if (error instanceof PersistError) researchEnd = 'persist_failed'
        else if (!isAbortError(error)) researchEnd = 'turn_error'
        throw error
      } finally {
        if (!opts.sharedVerification) verification = new Verification()
        if (turn.compactGeneration > session.compactGeneration) {
          // Compaction commits before its event is yielded, even if the stream is closed there.
          session.compactGeneration = turn.compactGeneration
          messages = turn.messages
        }
        if (research && researchTurn) {
          // Returning the generator early skips the normal query-loop result.
          const reason = researchEnd ?? (turn.cancelKind === 'cancel' ? 'cancelled' : 'aborted')
          collectResearch(() => research.finishTurn(researchTurn, reason, Date.now()))
        }
        if (ownsHistoryTurn) fileHistory.endTurn()
        setLiveTurn(null)
        await runQueuedCompact()
      }
      // Not in the finally block: a closed stream has no reader, so the next turn shows it.
      yield* queuedNotice()
      return finished
      } finally {
        stopLockRenew?.()
      }
    },

    async compactNow() {
      if (liveTurn !== null) {
        compactQueued = true
        return
      }
      await runCompactNow()
    },

    reloadSystem(next: SystemPart[]) {
      system = next
    },

    setInstructionFiles(mode: import('../config').InstructionFilesMode) {
      instructionFiles = mode
    },

    async setModel(next: SessionEngineOptions['model'], nextProvider?: SessionEngineOptions['provider']) {
      session.model = next.id
      session.updatedAt = Date.now()
      model = next
      if (nextProvider !== undefined) provider = nextProvider
      await opts.store.upsertSession(session)
    },

    async setPermissionMode(mode: PermissionMode) {
      const current = liveTurn?.permissionMode ?? session.permissionMode
      if (mode === 'plan') {
        if (current !== 'plan') {
          session.prePlanMode = current
          if (liveTurn) liveTurn.prePlanMode = current
        }
      } else if (current === 'plan') {
        if (session.prePlanMode !== undefined) delete session.prePlanMode
        if (liveTurn && liveTurn.prePlanMode !== undefined) delete liveTurn.prePlanMode
      }
      session.permissionMode = mode
      if (liveTurn) liveTurn.permissionMode = mode
      session.updatedAt = Date.now()
      if (system !== undefined) system = applyPermissionMode(system, mode)
      const stopPrompts = mode === 'dontAsk' && current !== 'dontAsk'
      if (stopPrompts) {
        dontAsk.abort()
        opts.onEnterDontAsk?.()
      }
      await opts.store.upsertSession(session)
      if (stopPrompts) {
        await Promise.all([...childEngines.values()].map((child) => child.setPermissionMode(mode)))
      }
    },

    async setFollowup(text: string) {
      return writeFollowup(session, opts.store, text)
    },

    async clearFollowup() {
      await writeFollowup(session, opts.store, null)
    },

    getFollowup() {
      return session.followup ?? null
    },

    liveTurnId() {
      return liveTurn?.id ?? null
    },

    whenTreeStop,

    abort(kind?: 'cancel' | 'interrupt') {
      cancelBackgroundReview?.()
      cancelBackgroundReview = undefined
      replayAbort?.abort()
      if (kind === 'cancel') {
        let abortedLiveChild = false
        for (const child of childEngines.values()) {
          if (child.liveTurnId() !== null) abortedLiveChild = true
          child.abort('cancel')
        }
        if (liveTurn) {
          if (liveTurn.cancelKind === undefined) liveTurn.cancelKind = 'cancel'
          abortTurn(liveTurn.abort)
          startTreeStopFlight(abortedLiveChild)
          return
        }
        startTreeStopFlight(abortedLiveChild)
        startThisSessionLeftoverFlight()
        return
      }
      if (liveTurn) {
        if (liveTurn.cancelKind === undefined) liveTurn.cancelKind = kind ?? 'interrupt'
        abortTurn(liveTurn.abort)
      }
      startThisSessionLeftoverFlight()
    },

    async close(closeOpts) {
      cancelBackgroundReview?.()
      cancelBackgroundReview = undefined
      if (closed) return
      closed = true
      try {
        await lifecycle.run('SessionEnd', { sessionId: session.id, cwd: session.cwd })
      } finally {
        if (closeOpts?.releaseLock === false) return
        const lock = opts.sessionLock
        if (!lock) return
        try {
          await opts.store.releaseSessionLock(session.id, lock.holderId)
        } catch {
          // best-effort lock release
        }
      }
    },
  }
  if (session.job?.pendingResetSha) {
    await finishRewind()
  }
  return engine
}

function startDetachedReview(opts: {
  provider: SessionEngineOptions['provider']
  parentSession: import('../types').SessionRecord
  messages: Message[]
  system: SystemPart[] | undefined
  tools: SessionEngineOptions['tools']
  compact: SessionEngineOptions['compact']
  model: SessionEngineOptions['model']
  instructionFiles: import('../config').InstructionFilesMode
  projectTrust: ProjectTrust
}): () => void {
  const reviewTools = filterBackgroundReviewTools(opts.tools)
  if (reviewTools.length === 0) return () => {}
  const store = createMemoryStore()
  const session = backgroundReviewSession(opts.parentSession)
  let cancelled = false
  let child: SessionEngine | undefined
  void (async () => {
    try {
      await store.createSession(session)
      const childOpts: SessionEngineOptions = {
        session,
        messages: opts.messages.map((msg) => ({ ...msg, blocks: [...msg.blocks] })) as Message[],
        provider: opts.provider,
        store,
        tools: reviewTools,
        compact: opts.compact,
        model: opts.model,
        maxRounds: 8,
        askUser: async () => 'deny',
        bare: true,
        instructionFiles: opts.instructionFiles,
        projectTrust: opts.projectTrust,
      }
      if (opts.system !== undefined) childOpts.system = opts.system
      child = await createSessionEngine(childOpts)
      if (cancelled) {
        child.abort()
        return
      }
      const gen = child.submitMessage(BACKGROUND_REVIEW_PROMPT)
      for await (const _ of gen) {
        if (cancelled) {
          child.abort()
          break
        }
      }
    } catch {
      // persist-detached; the parent turn already finished
    } finally {
      try {
        child?.abort()
        await child?.close({ releaseLock: false })
      } catch {
        // ignore
      }
    }
  })()
  return () => {
    cancelled = true
    child?.abort()
  }
}

function startLockRenew(
  store: SessionEngineOptions['store'],
  sessionId: string,
  lock: { holderId: string; ttlMs?: number },
): () => void {
  const timer = setInterval(() => {
    void store.renewSessionLock(sessionId, lock.holderId, lock.ttlMs).catch(() => {
      // keep the turn going; next renew or submit will fail closed
    })
  }, SESSION_LOCK_RENEW_MS)
  timer.unref?.()
  return () => clearInterval(timer)
}

function mergeMailboxNotices(notices: string[], text: string): string {
  const body = `[mailbox]\n${notices.join('\n\n')}`
  const trimmed = text.trim()
  if (trimmed === '' || trimmed === '[mailbox]') return body
  return `${body}\n\n${text}`
}

function userSubmitToBlocks(input: UserSubmitInput): { text: string; blocks: UserOrToolBlock[] } {
  if (typeof input === 'string') {
    return { text: input, blocks: [{ type: 'text', text: input }] }
  }
  const text = input.text ?? ''
  const blocks: UserOrToolBlock[] = []
  if (text !== '') blocks.push({ type: 'text', text })
  for (const image of input.images ?? []) {
    if (image.data.length === 0) continue
    blocks.push({ type: 'image', mediaType: image.mediaType, data: image.data })
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
  return { text, blocks }
}
