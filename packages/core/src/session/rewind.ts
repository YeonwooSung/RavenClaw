import { getSessionWorktree, runGit } from '../tools/session-worktree'
import { projectSessionTodos } from '../tools/todo'
import type { JobCheckpoint, Message, SessionRecord, SessionStore } from '../types'
import { formatUndoNotice, type FileHistory, type UndoResult } from './file-history'
import { clearSessionJobError, setSessionJobError } from './job'
import { saveUncommitted } from './save-uncommitted'

/** Tools whose edits file history can restore, directly or through a child agent. */
const FILE_TOOLS = new Set(['Edit', 'Write', 'ApplyPatch', 'NotebookEdit', 'Agent'])

export function dropLastUserTurn(messages: Message[]): Message[] {
  let lastUser = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUser = i
      break
    }
  }
  if (lastUser < 0) return messages
  return messages.slice(0, lastUser)
}

export function lastUserText(messages: Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role !== 'user') continue
    const parts = msg.blocks.filter((b) => b.type === 'text').map((b) => b.text)
    const text = parts.join('')
    return text === '' ? undefined : text
  }
  return undefined
}

export function formatRewindNotice(undo: UndoResult, dropped: number): string {
  if (undo.blocked === true) return 'a turn is in progress'
  const filePart = formatUndoNotice(undo)
  const dropPart =
    dropped <= 0 ? undefined : dropped === 1 ? 'dropped 1 message' : `dropped ${dropped} messages`
  if (!dropPart) return filePart === 'nothing to undo' ? 'nothing to rewind' : filePart
  if (filePart === 'nothing to undo') return dropPart
  return `${filePart}; ${dropPart}`
}

export async function rewindLastTurn(opts: {
  fileHistory: FileHistory
  messages: Message[]
  store?: SessionStore
  sessionId?: string
  generation?: number
  session?: SessionRecord
}): Promise<{ ok: boolean; notice: string; messages: Message[] }> {
  if (opts.fileHistory.peekLast?.()?.open === true) {
    return {
      ok: false,
      notice: formatRewindNotice({ restored: [], removed: [], blocked: true }, 0),
      messages: opts.messages,
    }
  }

  const next = dropLastUserTurn(opts.messages)
  const dropped = opts.messages.slice(next.length)
  const droppedIds = dropped.map((msg) => msg.id)
  if (opts.store !== undefined && opts.sessionId !== undefined && droppedIds.length > 0) {
    // A generation names one boundary, so every rewind takes the next one.
    const generation = (opts.session?.compactGeneration ?? opts.generation ?? 0) + 1
    try {
      await opts.store.recordCompact(opts.sessionId, generation, 'rewind', droppedIds)
    } catch {
      return { ok: false, notice: 'rewind persist failed', messages: opts.messages }
    }
    if (opts.session) opts.session.compactGeneration = generation
  }

  const undo = (await opts.fileHistory.undoTurn?.(droppedIds)) ?? { restored: [], removed: [] }
  if (undo.blocked === true) {
    return { ok: false, notice: formatRewindNotice(undo, 0), messages: opts.messages }
  }

  let notice = formatRewindNotice(undo, droppedIds.length)
  const unrestored = unrestoredNotice(opts.fileHistory, next, dropped)
  if (unrestored !== undefined) notice = `${notice}; ${unrestored}`
  if (droppedIds.length > 0 && opts.session && opts.store) {
    const snapshot = lastTodoCheckpoint(next)
    const hasAssistant = next.some((msg) => msg.role === 'assistant')
    if (!(snapshot === undefined && hasAssistant)) {
      const nextTodos = snapshot
        ? snapshot.todoSnapshot.map((item) => ({ ...item }))
        : []
      const toWrite = { ...opts.session, todos: nextTodos, updatedAt: Date.now() }
      try {
        await opts.store.upsertSession(toWrite)
      } catch {
        return { ok: false, notice: 'rewind persist failed', messages: next }
      }
      opts.session.todos = nextTodos
      opts.session.updatedAt = toWrite.updatedAt
      try {
        projectSessionTodos(opts.session.cwd, opts.session.todos ?? [])
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        notice = `${notice}; todo.json write failed: ${detail}`
      }
    }
  }

  return { ok: true, notice, messages: next }
}

/** Says so when the dropped messages do not start a turn that file history knows. */
function unrestoredNotice(history: FileHistory, kept: Message[], dropped: Message[]): string | undefined {
  const started = (msg: Message) => msg.role === 'user' && history.startedTurn?.(msg.id) === true
  if (dropped.length === 0 || dropped.some(started)) return undefined
  const succeeded = new Set(dropped.flatMap((msg) => (msg.role === 'tool' && msg.ok ? [msg.toolUseId] : [])))
  const wrote = dropped.some(
    (msg) =>
      msg.role === 'assistant' &&
      msg.blocks.some((block) => block.type === 'tool_use' && FILE_TOOLS.has(block.name) && succeeded.has(block.id)),
  )
  if (kept.some(started)) {
    // The dropped user message was added while the turn ran, for example by /steer.
    return wrote ? 'files not restored: only the end of the turn was dropped, rewind again to restore them' : undefined
  }
  if (!wrote && history.pendingCount() === 0) return undefined
  return 'files not restored: no file history for the dropped turn'
}

function lastGitCheckpoint(messages: Message[]): JobCheckpoint | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    const sha = msg?.role === 'assistant' ? msg.checkpoint?.commitSha : undefined
    if (msg?.role === 'assistant' && sha) return msg.checkpoint
  }
  return undefined
}

function lastTodoCheckpoint(messages: Message[]): JobCheckpoint | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role === 'assistant' && msg.checkpoint) return msg.checkpoint
  }
  return undefined
}

export async function rewindToCheckpoint(opts: {
  session: SessionRecord
  messages: Message[]
  store: SessionStore
}): Promise<{ ok: boolean; notice: string; messages: Message[] }> {
  const job = opts.session.job
  if (!job) {
    return { ok: false, notice: 'nothing to rewind', messages: opts.messages }
  }

  const next = dropLastUserTurn(opts.messages)
  const droppedIds = opts.messages.slice(next.length).map((msg) => msg.id)
  const checkpoint = lastGitCheckpoint(next)
  const sha = checkpoint?.commitSha ?? job.baseCommitSha

  const saved = saveUncommitted(job.worktreePath, opts.session.id, sha)
  if (!saved.ok) return { ok: false, notice: saveFailedNotice(saved.error), messages: opts.messages }

  // A generation names one boundary, so every rewind takes the next one.
  const generation = opts.session.compactGeneration + 1
  const nextSession: SessionRecord = {
    ...opts.session,
    ...(droppedIds.length > 0 ? { compactGeneration: generation } : {}),
    job: { ...job, pendingResetSha: sha },
    updatedAt: Date.now(),
  }
  try {
    await opts.store.recordCompactAndUpsertSession({
      session: nextSession,
      inactivatedIds: droppedIds,
      generation,
      summary: 'rewind',
    })
  } catch {
    return { ok: false, notice: `rewind persist failed${savedNotice(saved.ref)}`, messages: opts.messages }
  }
  opts.session.job = nextSession.job
  opts.session.compactGeneration = nextSession.compactGeneration
  opts.session.updatedAt = nextSession.updatedAt

  const reset = hardReset(job.worktreePath, sha)
  if (!reset.ok) {
    const detail = reset.stderr.trim() || reset.stdout.trim() || 'git reset failed'
    const notice = `rewind reset failed: ${detail}`
    setSessionJobError(opts.session, notice)
    opts.session.updatedAt = Date.now()
    try {
      await opts.store.upsertSession(opts.session)
    } catch {
      // surface the reset failure even if jobError persist fails
    }
    return { ok: false, notice: `${notice}${savedNotice(saved.ref)}`, messages: next }
  }

  const nextJob = { ...opts.session.job }
  delete nextJob.pendingResetSha
  opts.session.job = nextJob
  opts.session.todos = checkpoint
    ? checkpoint.todoSnapshot.map((item) => ({ ...item }))
    : []
  clearSessionJobError(opts.session)
  opts.session.updatedAt = Date.now()
  try {
    await opts.store.upsertSession(opts.session)
  } catch {
    return { ok: false, notice: `rewind persist failed${savedNotice(saved.ref)}`, messages: next }
  }

  const root = getSessionWorktree(opts.session.id)?.originalCwd ?? opts.session.cwd
  let notice = `${formatRewindNotice({ restored: [], removed: [] }, droppedIds.length)}${savedNotice(saved.ref)}${dirtyNotice(checkpoint)}`
  try {
    projectSessionTodos(root, opts.session.todos ?? [])
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    notice = `${notice}; todo.json write failed: ${detail}`
  }

  return { ok: true, notice, messages: next }
}

function hardReset(worktree: string, sha: string): ReturnType<typeof runGit> {
  // Recursing would wipe edits inside submodules, which cannot be saved from here.
  return runGit(worktree, ['-c', 'submodule.recurse=false', 'reset', '--hard', sha])
}

function saveFailedNotice(error: string): string {
  return `rewind reset failed: could not save uncommitted changes, nothing was reset: ${error}`
}

function savedNotice(ref: string | undefined): string {
  return ref === undefined ? '' : `; uncommitted changes saved as ${ref}`
}

function dirtyNotice(checkpoint: JobCheckpoint | undefined): string {
  return checkpoint?.dirty === true
    ? '; the checkpoint had uncommitted edits, which are not part of it'
    : ''
}

export interface RewindResetResult {
  ran: boolean
  ok: boolean
  notice?: string
  /** Holds the uncommitted changes the reset replaced. */
  savedRef?: string
}

export async function maybeFinishRewindReset(opts: {
  session: SessionRecord
  store: SessionStore
  messages?: Message[]
}): Promise<RewindResetResult> {
  const job = opts.session.job
  const sha = job?.pendingResetSha
  if (!job || !sha) return { ran: false, ok: true }

  const saved = saveUncommitted(job.worktreePath, opts.session.id, sha)
  const reset = saved.ok ? hardReset(job.worktreePath, sha) : undefined
  if (!saved.ok || !reset?.ok) {
    const detail = reset?.stderr.trim() || reset?.stdout.trim() || 'git reset failed'
    const notice = saved.ok ? `rewind reset failed: ${detail}` : saveFailedNotice(saved.error)
    setSessionJobError(opts.session, notice)
    opts.session.updatedAt = Date.now()
    try {
      await opts.store.upsertSession(opts.session)
    } catch {
      // surface the reset failure even if jobError persist fails
    }
    return { ran: true, ok: false, notice: `${notice}${savedNotice(saved.ok ? saved.ref : undefined)}` }
  }

  const rows = opts.messages ?? (opts.store.loadMessages ? await opts.store.loadMessages(opts.session.id) : [])
  const checkpoint = lastGitCheckpoint(rows)
  opts.session.todos = checkpoint
    ? checkpoint.todoSnapshot.map((item) => ({ ...item }))
    : []
  const nextJob = { ...job }
  delete nextJob.pendingResetSha
  opts.session.job = nextJob
  clearSessionJobError(opts.session)
  opts.session.updatedAt = Date.now()
  try {
    await opts.store.upsertSession(opts.session)
  } catch {
    return { ran: true, ok: false, notice: `rewind persist failed${savedNotice(saved.ref)}` }
  }
  const root = getSessionWorktree(opts.session.id)?.originalCwd ?? opts.session.cwd
  const target = checkpoint?.commitSha === sha ? checkpoint : undefined
  let notice = `${formatRewindNotice({ restored: [], removed: [] }, 0)}${savedNotice(saved.ref)}${dirtyNotice(target)}`
  try {
    projectSessionTodos(root, opts.session.todos ?? [])
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    notice = `${notice}; todo.json write failed: ${detail}`
  }
  return { ran: true, ok: true, notice, ...(saved.ref !== undefined ? { savedRef: saved.ref } : {}) }
}
