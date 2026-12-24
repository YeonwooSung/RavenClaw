import { isSummary, startsUserTurn } from '../loop/repair'
import { runGit, type GitResult } from '../git-guard'
import { commitAt, getSessionWorktree, gitToplevel } from '../tools/session-worktree'
import { projectSessionTodos } from '../tools/todo'
import type { ProjectTrust } from '../trust'
import type { JobCheckpoint, Message, SessionJob, SessionRecord, SessionStore } from '../types'
import { lastGitCheckpoint, lastTodoCheckpoint } from './checkpoint'
import { formatUndoNotice, type FileHistory, type UndoResult } from './file-history'
import { clearSessionJobError, setSessionJobError } from './job'
import { saveUncommitted } from './save-uncommitted'

/** Tools whose edits file history can restore, directly or through a child agent. */
const FILE_TOOLS = new Set(['Edit', 'Write', 'ApplyPatch', 'NotebookEdit', 'Agent'])

export function dropLastUserTurn(messages: Message[]): Message[] {
  const lastUser = messages.findLastIndex(startsUserTurn)
  if (lastUser < 0) return messages
  return messages.slice(0, lastUser)
}

export function lastUserText(messages: Message[]): string | undefined {
  const last = messages.findLast(startsUserTurn)
  const text = last?.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
  return text === '' ? undefined : text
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

/**
 * The stored ids of the dropped messages. Role repair joins consecutive messages in
 * memory under the first id, so the store can hold rows the conversation no longer names.
 */
async function storedDroppedIds(
  store: SessionStore | undefined,
  sessionId: string | undefined,
  kept: Message[],
  dropped: Message[],
): Promise<string[]> {
  const ids = dropped.map((msg) => msg.id)
  if (ids.length === 0 || sessionId === undefined || store?.loadMessages === undefined) return ids
  const rows = (await store.loadMessages(sessionId)).map((msg) => msg.id)
  const start = rows.indexOf(ids[0] ?? '')
  if (start < 0) return ids
  const known = new Set([...kept.map((msg) => msg.id), ...ids])
  return [...ids, ...rows.slice(start).filter((id) => !known.has(id))]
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

  if (lastTurnIsSummarised(opts.messages)) return { ok: false, notice: SUMMARISED_NOTICE, messages: opts.messages }

  const next = dropLastUserTurn(opts.messages)
  const dropped = opts.messages.slice(next.length)
  let droppedIds: string[]
  try {
    droppedIds = await storedDroppedIds(opts.store, opts.sessionId, next, dropped)
  } catch {
    return { ok: false, notice: 'rewind persist failed', messages: opts.messages }
  }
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
        return { ok: false, notice: `${notice}; rewind persist failed`, messages: next }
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
    // An earlier version saved the dropped message while the turn ran, for example by /steer.
    return wrote ? 'files not restored: only the end of the turn was dropped, rewind again to restore them' : undefined
  }
  if (!wrote && history.pendingCount() === 0) return undefined
  return 'files not restored: no file history for the dropped turn'
}

/** True when the prompt of the last turn is no longer a row, only part of a summary. */
function lastTurnIsSummarised(messages: Message[]): boolean {
  return !messages.some(startsUserTurn) && messages.some(isSummary)
}

const SUMMARISED_NOTICE =
  'cannot rewind: a compaction summarized the start of this turn, so there is no point to go back to; nothing was changed'

/**
 * The commit that belongs to the last message that stays. A cut conversation does not show whether
 * earlier turns made commits, so the base commit is right only if nothing was cut or HEAD is there.
 */
async function resetTarget(
  job: SessionJob,
  kept: Message[],
  store: SessionStore,
  sessionId: string,
): Promise<{ ok: true; sha: string; checkpoint?: JobCheckpoint } | { ok: false; notice: string }> {
  if (gitToplevel(job.worktreePath) === undefined) return { ok: false, notice: saveFailedNotice('not a git worktree') }
  const checkpoint = lastGitCheckpoint(kept)
  const sha = checkpoint?.commitSha ?? job.baseCommitSha
  const target = commitAt(job.worktreePath, sha)
  if (checkpoint === undefined && commitAt(job.worktreePath, 'HEAD') !== target) {
    let cut: boolean
    try {
      cut = kept.some(isSummary) || (await store.listBoundaries(sessionId)).some((text) => text !== 'rewind')
    } catch {
      return { ok: false, notice: 'cannot rewind: the history of this session could not be read; nothing was changed' }
    }
    if (cut) {
      return {
        ok: false,
        notice: 'cannot rewind: no known commit belongs to the conversation before this turn, because earlier messages were compacted or cleared; nothing was changed',
      }
    }
  }
  if (target === undefined) {
    return { ok: false, notice: `cannot rewind: commit ${sha.slice(0, 12)} is gone from ${job.worktreePath}; nothing was changed` }
  }
  return { ok: true, sha, ...(checkpoint ? { checkpoint } : {}) }
}

export async function rewindToCheckpoint(opts: {
  session: SessionRecord
  messages: Message[]
  store: SessionStore
  trust?: ProjectTrust | undefined
}): Promise<{ ok: boolean; notice: string; messages: Message[] }> {
  const job = opts.session.job
  if (!job) {
    return { ok: false, notice: 'nothing to rewind', messages: opts.messages }
  }

  if (lastTurnIsSummarised(opts.messages)) return { ok: false, notice: SUMMARISED_NOTICE, messages: opts.messages }

  const next = dropLastUserTurn(opts.messages)
  let droppedIds: string[]
  try {
    droppedIds = await storedDroppedIds(opts.store, opts.session.id, next, opts.messages.slice(next.length))
  } catch {
    return { ok: false, notice: 'rewind persist failed', messages: opts.messages }
  }
  const target = await resetTarget(job, next, opts.store, opts.session.id)
  if (!target.ok) return { ok: false, notice: target.notice, messages: opts.messages }
  const { sha, checkpoint } = target

  const saved = saveUncommitted(job.worktreePath, opts.session.id, sha, opts.trust)
  if (!saved.ok) return { ok: false, notice: saveFailedNotice(saved.error), messages: opts.messages }

  // A generation names one boundary, so every rewind takes the next one.
  const generation = opts.session.compactGeneration + 1
  const pendingJob: SessionJob = { ...job, pendingResetSha: sha }
  const nextSession: SessionRecord = {
    ...opts.session,
    ...(droppedIds.length > 0 ? { compactGeneration: generation } : {}),
    job: pendingJob,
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
    return { ok: false, notice: `rewind persist failed${savedNotice(saved)}`, messages: opts.messages }
  }
  opts.session.job = pendingJob
  opts.session.compactGeneration = nextSession.compactGeneration
  opts.session.updatedAt = nextSession.updatedAt

  const reset = hardReset(job.worktreePath, sha, opts.trust)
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
    return { ok: false, notice: `${notice}${savedNotice(saved)}`, messages: next }
  }

  const nextJob = { ...pendingJob }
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
    return { ok: false, notice: `rewind persist failed${savedNotice(saved)}`, messages: next }
  }

  const root = getSessionWorktree(opts.session.id)?.originalCwd ?? opts.session.cwd
  let notice = `${formatRewindNotice({ restored: [], removed: [] }, droppedIds.length)}${savedNotice(saved)}${dirtyNotice(checkpoint)}`
  try {
    projectSessionTodos(root, opts.session.todos ?? [])
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    notice = `${notice}; todo.json write failed: ${detail}`
  }

  return { ok: true, notice, messages: next }
}

function hardReset(worktree: string, sha: string, trust: ProjectTrust | undefined): GitResult {
  // Recursing would wipe edits inside submodules, which cannot be saved from here.
  return runGit(worktree, ['-c', 'submodule.recurse=false', 'reset', '--hard', sha], { trust })
}

function saveFailedNotice(error: string): string {
  return `rewind reset failed: could not save the work it would drop, nothing was reset: ${error}`
}

function savedNotice(save: { ref?: string; saved?: string }): string {
  return save.ref === undefined ? '' : `; ${save.saved ?? 'work'} saved as ${save.ref}`
}

function dirtyNotice(checkpoint: JobCheckpoint | undefined): string {
  if (checkpoint?.dirty === 'unknown') return '; whether the checkpoint had uncommitted edits is unknown, they are not part of it'
  return checkpoint?.dirty === true
    ? '; the checkpoint had uncommitted edits, which are not part of it'
    : ''
}

export interface RewindResetResult {
  ran: boolean
  ok: boolean
  notice?: string
  /** Holds the uncommitted changes and commits the reset dropped. */
  savedRef?: string
}

export async function maybeFinishRewindReset(opts: {
  session: SessionRecord
  store: SessionStore
  messages?: Message[]
  trust?: ProjectTrust | undefined
}): Promise<RewindResetResult> {
  const job = opts.session.job
  const sha = job?.pendingResetSha
  if (!job || !sha) return { ran: false, ok: true }

  const saved = saveUncommitted(job.worktreePath, opts.session.id, sha, opts.trust)
  const reset = saved.ok ? hardReset(job.worktreePath, sha, opts.trust) : undefined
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
    return { ran: true, ok: false, notice: `${notice}${saved.ok ? savedNotice(saved) : ''}` }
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
    // The store still has the flag, so keep retrying.
    opts.session.job = job
    return { ran: true, ok: false, notice: `rewind persist failed${savedNotice(saved)}` }
  }
  const root = getSessionWorktree(opts.session.id)?.originalCwd ?? opts.session.cwd
  const target = checkpoint?.commitSha === sha ? checkpoint : undefined
  let notice = `${formatRewindNotice({ restored: [], removed: [] }, 0)}${savedNotice(saved)}${dirtyNotice(target)}`
  try {
    projectSessionTodos(root, opts.session.todos ?? [])
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    notice = `${notice}; todo.json write failed: ${detail}`
  }
  return { ran: true, ok: true, notice, ...(saved.ref !== undefined ? { savedRef: saved.ref } : {}) }
}
