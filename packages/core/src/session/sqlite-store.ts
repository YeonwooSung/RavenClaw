import { Database } from 'bun:sqlite'
import {
  PersistError,
  SESSION_LOCK_TTL_MS,
  SessionLockError,
  sessionLockedMessage,
} from '../types'
import type {
  Funding,
  JobCheckpoint,
  Message,
  PermissionMode,
  PermissionRule,
  RoundEnd,
  SessionJob,
  SessionListFilter,
  SessionRecord,
  SessionStore,
  TokenUsage,
} from '../types'
import { clipAgentMailBody } from '../tasks/mailbox'
import { isIncompleteResult } from '../loop/pairing'
import { addedTailResults, isRestoredNotes, markStoredSummary, repairRoleAlternation } from '../loop/repair'
import { SHARED_WITH_BRANCH, withoutNotesNodes } from './branch-nodes'
import { parseTodoItems, type TodoItem } from '../tools/todo'
import { applyMigrations } from './schema'
import {
  deletePendingAskRow,
  getPendingAskRow,
  listPendingAskRows,
  upsertPendingAskRow,
} from './pending-asks'
import {
  appendStreamEventRow,
  deleteStreamEventsBySession,
  lastStreamSeqRow,
  listStreamEventRowsAfter,
} from './stream-events'
import {
  indexMessageFts,
  searchMessages,
  unindexMessagesFts,
  type MessageSearchHit,
} from './search'

type SessionRow = {
  id: string
  created_at: number
  updated_at: number
  cwd: string
  model: string
  permission_mode: string
  pre_plan_mode: string | null
  compact_generation: number
  usage_json: string
  title: string | null
  parent_session_id: string | null
  funding: string
  todos_json: string | null
  job_json: string | null
  job_auto_commit: number
  last_end_json: string | null
  job_error: string | null
  followup_text: string | null
  pending_reset_sha: string | null
  leaf_id: string | null
}

type MessageRow = {
  id: string
  session_id: string
  created_at: number
  role: string
  blocks_json: string
  tool_use_id: string | null
  ok: number | null
  persist_path: string | null
  usage_json: string | null
  read_mtime_ms: number | null
  external_read_path: string | null
  checkpoint_json: string | null
  active: number
  generation: number
  parent_id: string | null
}

type LockRow = { holder_id: string; holder_name: string | null; expires_at: number }

type RuleRow = {
  id: string
  session_id: string
  tool: string
  spec_json: string
  behavior: string
}

function sqliteCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

function sqliteErrno(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'errno' in error) {
    const errno = (error as { errno?: unknown }).errno
    if (typeof errno === 'number') return errno
  }
  return undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toPersistError(error: unknown): PersistError {
  if (error instanceof SessionLockError) throw error
  if (error instanceof PersistError) return error
  const code = sqliteCode(error)
  const errno = sqliteErrno(error)
  const message = errorMessage(error)
  if (code === 'SQLITE_BUSY' || code?.startsWith('SQLITE_BUSY') || errno === 5) {
    return new PersistError('busy', message)
  }
  if (code === 'SQLITE_LOCKED' || code?.startsWith('SQLITE_LOCKED') || errno === 6) {
    return new PersistError('locked', message)
  }
  if (
    code === 'SQLITE_CORRUPT' ||
    code === 'SQLITE_NOTADB' ||
    errno === 11 ||
    errno === 26
  ) {
    return new PersistError('corrupt', message)
  }
  if (code === 'SQLITE_READONLY' || code?.startsWith('SQLITE_READONLY') || errno === 8) {
    return new PersistError('readonly', message)
  }
  return new PersistError('unknown', message)
}

function isUniqueConstraint(error: unknown): boolean {
  const code = sqliteCode(error)
  const errno = sqliteErrno(error)
  return (
    code === 'SQLITE_CONSTRAINT' ||
    code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    errno === 19 ||
    errno === 1555 ||
    errno === 2067
  )
}

function assertCompactSpliceInserted(inserted: Message[]): void {
  const oneUser = inserted.length === 1 && inserted[0]?.role === 'user'
  const roles = inserted.map((message) => message.role).sort().join()
  if (!oneUser && roles !== 'assistant,user') {
    throw new PersistError('unknown', 'invalid compact splice')
  }
}

function assertNewMessageIds(inserted: Message[], exists: (id: string) => boolean): void {
  const seen = new Set<string>()
  for (const message of inserted) {
    if (seen.has(message.id) || exists(message.id)) {
      throw new PersistError('unknown', `duplicate message id ${message.id}`)
    }
    seen.add(message.id)
  }
}

function throwIfCompactMovesBranch(
  boundaryId: string,
  pathIds: Set<string>,
  rows: MessageRow[],
): void {
  const byId = new Map(rows.map((row) => [row.id, row]))
  for (const row of rows) {
    // Notes left aside by /branch are not a branch; what someone wrote after them is.
    if (row.active !== 1 || pathIds.has(row.id) || isRestoredNotes(messageFromRow(row))) continue
    const seen = new Set<string>()
    let id: string | null = row.id
    while (id !== null) {
      if (seen.has(id)) throw new PersistError('unknown', 'message cycle')
      seen.add(id)
      if (id === boundaryId) {
        throw new PersistError('unknown', SHARED_WITH_BRANCH)
      }
      id = byId.get(id)?.parent_id ?? null
    }
  }
}

function sessionFromRow(row: SessionRow): SessionRecord {
  const session: SessionRecord = {
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cwd: row.cwd,
    model: row.model,
    permissionMode: row.permission_mode as PermissionMode,
    compactGeneration: row.compact_generation,
    usage: JSON.parse(row.usage_json) as TokenUsage,
    funding: row.funding as Funding,
  }
  if (row.pre_plan_mode != null) session.prePlanMode = row.pre_plan_mode as PermissionMode
  if (row.title != null) session.title = row.title
  if (row.parent_session_id != null) session.parentSessionId = row.parent_session_id
  const todos = todosFromJson(row.todos_json)
  if (todos !== undefined) session.todos = todos
  const job = jobFromJson(row.job_json)
  if (job !== undefined) {
    if (row.pending_reset_sha != null && row.pending_reset_sha !== '') {
      job.pendingResetSha = row.pending_reset_sha
    }
    session.job = job
  }
  if (row.job_auto_commit === 1) session.jobAutoCommit = true
  const lastEnd = lastEndFromJson(row.last_end_json)
  if (lastEnd !== undefined) session.lastEnd = lastEnd
  if (row.job_error != null && row.job_error !== '') session.jobError = row.job_error
  if (row.followup_text != null && row.followup_text !== '') session.followup = row.followup_text
  if (row.leaf_id != null && row.leaf_id !== '') session.leafId = row.leaf_id
  return session
}

function serializeLastEnd(end: RoundEnd): string {
  if (end.reason === 'max_rounds') return JSON.stringify({ reason: 'max_rounds', round: end.round })
  if (
    end.reason === 'model_error' ||
    end.reason === 'rewind_pending' ||
    end.reason === 'persist_failed' ||
    end.reason === 'results_persist_failed'
  ) {
    return JSON.stringify({ reason: end.reason, error: String(end.error).slice(0, 500) })
  }
  return JSON.stringify({ reason: end.reason })
}

function lastEndFromJson(raw: string | null): RoundEnd | undefined {
  if (raw == null || raw === '') return undefined
  try {
    const parsed = JSON.parse(raw) as { reason?: unknown; round?: unknown; error?: unknown }
    if (typeof parsed.reason !== 'string') return undefined
    switch (parsed.reason) {
      case 'completed':
      case 'hook_stopped':
      case 'aborted':
      case 'cancelled':
      case 'context_full':
      case 'completed_unverified':
      case 'verification_failed':
      case 'tool_stalled':
        return { reason: parsed.reason }
      case 'max_rounds':
        if (typeof parsed.round !== 'number') return undefined
        return { reason: 'max_rounds', round: parsed.round }
      case 'model_error':
      case 'persist_failed':
      case 'results_persist_failed':
        return { reason: parsed.reason, error: String(parsed.error ?? '') }
      default:
        return undefined
    }
  } catch {
    return undefined
  }
}

function jobFromJson(raw: string | null): SessionJob | undefined {
  if (raw == null) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<SessionJob>
    if (
      typeof parsed.baseBranch !== 'string' ||
      typeof parsed.shadowBranch !== 'string' ||
      typeof parsed.baseCommitSha !== 'string' ||
      typeof parsed.worktreePath !== 'string'
    ) {
      return undefined
    }
    const job: SessionJob = {
      baseBranch: parsed.baseBranch,
      shadowBranch: parsed.shadowBranch,
      baseCommitSha: parsed.baseCommitSha,
      worktreePath: parsed.worktreePath,
    }
    if (typeof parsed.prNumber === 'number') job.prNumber = parsed.prNumber
    if (typeof parsed.prUrl === 'string') job.prUrl = parsed.prUrl
    if (typeof parsed.pendingResetSha === 'string') job.pendingResetSha = parsed.pendingResetSha
    return job
  } catch {
    return undefined
  }
}

function todosFromJson(raw: string | null): TodoItem[] | undefined {
  if (raw == null) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return undefined
    return parseTodoItems(parsed)
  } catch {
    return undefined
  }
}

function checkpointFromJson(raw: string | null): JobCheckpoint | undefined {
  if (raw == null) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<JobCheckpoint>
    if (typeof parsed.dirty !== 'boolean' && parsed.dirty !== 'unknown') {
      return undefined
    }
    const checkpoint: JobCheckpoint = {
      todoSnapshot: parseTodoItems(parsed.todoSnapshot),
      dirty: parsed.dirty,
    }
    if (typeof parsed.commitSha === 'string' && parsed.commitSha.length > 0) {
      checkpoint.commitSha = parsed.commitSha
    }
    return checkpoint
  } catch {
    return undefined
  }
}

function messageFromRow(row: MessageRow): Message {
  const blocks = JSON.parse(row.blocks_json) as Message['blocks']
  if (row.role === 'user') {
    return {
      id: row.id,
      role: 'user',
      blocks: blocks as Extract<Message, { role: 'user' }>['blocks'],
      createdAt: row.created_at,
    }
  }
  if (row.role === 'assistant') {
    const message: Extract<Message, { role: 'assistant' }> = {
      id: row.id,
      role: 'assistant',
      blocks: blocks as Extract<Message, { role: 'assistant' }>['blocks'],
      createdAt: row.created_at,
    }
    if (row.usage_json != null) message.usage = JSON.parse(row.usage_json) as TokenUsage
    const checkpoint = checkpointFromJson(row.checkpoint_json)
    if (checkpoint) message.checkpoint = checkpoint
    return message
  }
  if (row.role === 'tool') {
    const message: Extract<Message, { role: 'tool' }> = {
      id: row.id,
      role: 'tool',
      toolUseId: row.tool_use_id ?? '',
      ok: row.ok === 1,
      blocks: blocks as Extract<Message, { role: 'tool' }>['blocks'],
      createdAt: row.created_at,
    }
    if (row.persist_path != null) message.persistPath = row.persist_path
    if (row.read_mtime_ms != null) message.readMtimeMs = row.read_mtime_ms
    if (row.external_read_path != null) message.externalReadPath = row.external_read_path
    return message
  }
  throw new PersistError('corrupt', `unknown message role ${row.role}`)
}

function lockError(row: LockRow | null, now: number): SessionLockError {
  const holderName = row?.holder_name ?? undefined
  return new SessionLockError(
    sessionLockedMessage(holderName, row?.expires_at ?? now),
    row ? { ...(holderName !== undefined ? { holderName } : {}), expiresAt: row.expires_at } : undefined,
  )
}

function hasToolUse(message: Extract<Message, { role: 'assistant' }>): boolean {
  return message.blocks.some((block) => block.type === 'tool_use')
}

function sessionBind(session: SessionRecord) {
  return {
    $id: session.id,
    $created_at: session.createdAt,
    $updated_at: session.updatedAt,
    $cwd: session.cwd,
    $model: session.model,
    $permission_mode: session.permissionMode,
    $pre_plan_mode: session.prePlanMode ?? null,
    $compact_generation: session.compactGeneration,
    $usage_json: JSON.stringify(session.usage),
    $title: session.title ?? null,
    $parent_session_id: session.parentSessionId ?? null,
    $funding: session.funding,
    $todos_json: session.todos !== undefined ? JSON.stringify(session.todos) : null,
    $job_json: session.job !== undefined ? JSON.stringify(session.job) : null,
    $job_auto_commit: session.jobAutoCommit === true ? 1 : 0,
    $last_end_json: session.lastEnd !== undefined ? serializeLastEnd(session.lastEnd) : null,
    $job_error:
      session.jobError !== undefined && session.jobError !== '' ? session.jobError : null,
    $followup_text:
      session.followup !== undefined && session.followup !== '' ? session.followup : null,
    $pending_reset_sha: session.job?.pendingResetSha ?? null,
  }
}

function messageBind(sessionId: string, message: Message) {
  return {
    $id: message.id,
    $session_id: sessionId,
    $created_at: message.createdAt,
    $role: message.role,
    $blocks_json: JSON.stringify(message.blocks),
    $tool_use_id: message.role === 'tool' ? message.toolUseId : null,
    $ok: message.role === 'tool' ? (message.ok ? 1 : 0) : null,
    $persist_path:
      message.role === 'tool' && message.persistPath !== undefined
        ? message.persistPath
        : null,
    $usage_json:
      message.role === 'assistant' && message.usage !== undefined
        ? JSON.stringify(message.usage)
        : null,
    $read_mtime_ms:
      message.role === 'tool' && message.readMtimeMs !== undefined
        ? message.readMtimeMs
        : null,
    $external_read_path: message.role === 'tool' ? (message.externalReadPath ?? null) : null,
    $checkpoint_json:
      message.role === 'assistant' && message.checkpoint !== undefined
        ? JSON.stringify(message.checkpoint)
        : null,
  }
}

const sqliteStoreDbs = new WeakMap<object, Database>()

export function searchSessionStore(
  store: SessionStore,
  query: string,
  opts?: { sessionId?: string; limit?: number },
): MessageSearchHit[] {
  const db = sqliteStoreDbs.get(store)
  if (!db) return []
  try {
    return searchMessages(db, query, opts)
  } catch {
    return []
  }
}

export function sqliteStoreDatabase(store: SessionStore): Database | undefined {
  return sqliteStoreDbs.get(store)
}

// One live writer per session id. withWrite is a process-local mutex
// (store-wide is ok). A second store instance on the same file may read.
export function createSqliteStore(dbPath: string): SessionStore {
  const db = new Database(dbPath, { create: true })
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA foreign_keys = ON')
  applyMigrations(db)

  const insertSession = db.query(
    `INSERT INTO sessions (
       id, created_at, updated_at, cwd, model, permission_mode, pre_plan_mode,
       compact_generation, usage_json, title, parent_session_id, funding, todos_json,
       job_json, job_auto_commit, last_end_json, job_error, followup_text, pending_reset_sha
     ) VALUES (
       $id, $created_at, $updated_at, $cwd, $model, $permission_mode, $pre_plan_mode,
       $compact_generation, $usage_json, $title, $parent_session_id, $funding, $todos_json,
       $job_json, $job_auto_commit, $last_end_json, $job_error, $followup_text, $pending_reset_sha
     )`,
  )
  const upsertSessionSql = db.query(
    `INSERT INTO sessions (
       id, created_at, updated_at, cwd, model, permission_mode, pre_plan_mode,
       compact_generation, usage_json, title, parent_session_id, funding, todos_json,
       job_json, job_auto_commit, last_end_json, job_error, followup_text, pending_reset_sha
     ) VALUES (
       $id, $created_at, $updated_at, $cwd, $model, $permission_mode, $pre_plan_mode,
       $compact_generation, $usage_json, $title, $parent_session_id, $funding, $todos_json,
       $job_json, $job_auto_commit, $last_end_json, $job_error, $followup_text, $pending_reset_sha
     )
     ON CONFLICT(id) DO UPDATE SET
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       cwd = excluded.cwd,
       model = excluded.model,
       permission_mode = excluded.permission_mode,
       pre_plan_mode = excluded.pre_plan_mode,
       compact_generation = MAX(sessions.compact_generation, excluded.compact_generation),
       usage_json = excluded.usage_json,
       title = excluded.title,
       parent_session_id = excluded.parent_session_id,
       funding = excluded.funding,
       todos_json = excluded.todos_json,
       job_json = excluded.job_json,
       job_auto_commit = excluded.job_auto_commit,
       last_end_json = excluded.last_end_json,
       job_error = excluded.job_error,
       followup_text = excluded.followup_text,
       pending_reset_sha = excluded.pending_reset_sha`,
  )
  const updateSessionTodosSql = db.query(
    `UPDATE sessions SET todos_json = ?, updated_at = ? WHERE id = ?`,
  )
  const updateSessionTitleSql = db.query(
    `UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?`,
  )
  const selectSession = db.query(`SELECT * FROM sessions WHERE id = ?`)
  const selectLatestCompactGeneration = db.query<{ generation: number | null }, [string]>(
    `SELECT MAX(generation) AS generation FROM compact_boundaries WHERE session_id = ?`,
  )
  const selectBoundaries = db.query<{ summary: string }, [string]>(
    `SELECT summary FROM compact_boundaries WHERE session_id = ? ORDER BY generation`,
  )
  const insertMessage = db.query(
    `INSERT INTO messages (
       id, session_id, created_at, role, blocks_json, tool_use_id, ok,
       persist_path, usage_json, read_mtime_ms, external_read_path, checkpoint_json, active, generation,
       parent_id
     ) VALUES (
       $id, $session_id, $created_at, $role, $blocks_json, $tool_use_id, $ok,
       $persist_path, $usage_json, $read_mtime_ms, $external_read_path, $checkpoint_json, 1, 0,
       $parent_id
     )`,
  )
  const selectMessageById = db.query(`SELECT * FROM messages WHERE id = ?`)
  const updateMessage = db.query(
    `UPDATE messages SET
       session_id = $session_id,
       created_at = $created_at,
       role = $role,
       blocks_json = $blocks_json,
       tool_use_id = $tool_use_id,
       ok = $ok,
       persist_path = $persist_path,
       usage_json = $usage_json,
       read_mtime_ms = $read_mtime_ms,
       external_read_path = $external_read_path,
       checkpoint_json = $checkpoint_json
     WHERE id = $id`,
  )
  const upsertTool = db.query(
    `INSERT INTO messages (
       id, session_id, created_at, role, blocks_json, tool_use_id, ok,
       persist_path, usage_json, read_mtime_ms, external_read_path, active, generation
     ) VALUES (
       $id, $session_id, $created_at, $role, $blocks_json, $tool_use_id, $ok,
       $persist_path, $usage_json, $read_mtime_ms, $external_read_path, 1, 0
     )
     ON CONFLICT(id) DO UPDATE SET
       session_id = excluded.session_id,
       created_at = excluded.created_at,
       role = excluded.role,
       blocks_json = excluded.blocks_json,
       tool_use_id = excluded.tool_use_id,
       ok = excluded.ok,
       persist_path = excluded.persist_path,
       usage_json = excluded.usage_json,
       read_mtime_ms = excluded.read_mtime_ms,
       external_read_path = excluded.external_read_path,
       active = 1`,
  )
  const selectMessagesBySession = db.query(`SELECT * FROM messages WHERE session_id = ?`)
  const selectActiveIds = db.query(
    `SELECT id FROM messages WHERE session_id = ? AND active = 1`,
  )
  const updateLeaf = db.query(`UPDATE sessions SET leaf_id = ? WHERE id = ?`)
  const updateParent = db.query(`UPDATE messages SET parent_id = ? WHERE id = ?`)
  const renameMessage = db.query(`UPDATE messages SET id = ? WHERE id = ?`)
  const reparentChildren = db.query(
    `UPDATE messages SET parent_id = ? WHERE session_id = ? AND parent_id = ?`,
  )
  const moveLeaf = db.query(`UPDATE sessions SET leaf_id = ? WHERE id = ? AND leaf_id = ?`)
  const inactivateMessage = db.query(`UPDATE messages SET active = 0 WHERE id = ?`)
  const insertBoundary = db.query(
    `INSERT INTO compact_boundaries (session_id, generation, created_at, summary)
     VALUES (?, ?, ?, ?)`,
  )
  const bumpCompact = db.query(
    `UPDATE sessions SET compact_generation = ?, updated_at = ? WHERE id = ?`,
  )
  const deleteRules = db.query(`DELETE FROM permission_rules WHERE session_id = ?`)
  const deletePendingAsksBySession = db.query(`DELETE FROM pending_asks WHERE session_id = ?`)
  const deleteFtsBySession = db.query(`DELETE FROM messages_fts WHERE session_id = ?`)
  const deleteMessagesBySession = db.query(`DELETE FROM messages WHERE session_id = ?`)
  const deleteBoundariesBySession = db.query(`DELETE FROM compact_boundaries WHERE session_id = ?`)
  const deleteSessionRow = db.query(`DELETE FROM sessions WHERE id = ?`)
  const selectChildIds = db.query(`SELECT id FROM sessions WHERE parent_session_id = ?`)
  const insertRule = db.query(
    `INSERT INTO permission_rules (id, session_id, tool, spec_json, behavior)
     VALUES (?, ?, ?, ?, ?)`,
  )
  const selectRules = db.query(`SELECT * FROM permission_rules WHERE session_id = ?`)
  const insertMail = db.query(
    `INSERT INTO agent_mail (parent_session_id, created_at, body) VALUES (?, ?, ?)`,
  )
  const selectMail = db.query(
    `SELECT id, body FROM agent_mail WHERE parent_session_id = ? ORDER BY created_at, id`,
  )
  const deleteMailByIds = db.query(`DELETE FROM agent_mail WHERE id = ?`)
  const deleteExpiredLock = db.query(
    `DELETE FROM session_locks WHERE session_id = ? AND expires_at < ?`,
  )
  const selectLock = db.query(
    `SELECT holder_id, holder_name, expires_at FROM session_locks WHERE session_id = ?`,
  )
  const upsertLock = db.query(
    `INSERT INTO session_locks (
       session_id, holder_id, holder_pid, holder_name, acquired_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       holder_id = excluded.holder_id,
       holder_pid = excluded.holder_pid,
       holder_name = excluded.holder_name,
       acquired_at = excluded.acquired_at,
       expires_at = excluded.expires_at`,
  )
  const updateLockExpiry = db.query(
    `UPDATE session_locks SET expires_at = ? WHERE session_id = ? AND holder_id = ?`,
  )
  const deleteLock = db.query(
    `DELETE FROM session_locks WHERE session_id = ? AND holder_id = ?`,
  )

  let tail: Promise<void> = Promise.resolve()
  let depth = 0

  function beginImmediate<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // already rolled back
      }
      throw error
    }
  }

  async function retryOnce<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof SessionLockError) throw error
      const mapped = toPersistError(error)
      if (mapped.code === 'busy' || mapped.code === 'locked') {
        try {
          return await fn()
        } catch (retryError) {
          if (retryError instanceof SessionLockError) throw retryError
          throw toPersistError(retryError)
        }
      }
      throw mapped
    }
  }

  async function withWrite<T>(fn: () => Promise<T>): Promise<T> {
    if (depth > 0) return retryOnce(fn)
    let release!: () => void
    const prev = tail
    tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev
    depth += 1
    try {
      return await retryOnce(fn)
    } finally {
      depth -= 1
      release()
    }
  }

  function sessionLeafId(sessionId: string): string | null {
    const row = selectSession.get(sessionId) as SessionRow | null
    if (!row) throw new PersistError('unknown', `session not found: ${sessionId}`)
    return row.leaf_id
  }

  function insertMessageRow(sessionId: string, message: Message): void {
    beginImmediate(() => {
      const parentId = sessionLeafId(sessionId)
      const bind = messageBind(sessionId, message)
      try {
        insertMessage.run({ ...bind, $parent_id: parentId })
      } catch (error) {
        if (isUniqueConstraint(error)) {
          throw new PersistError('unknown', `duplicate message id ${message.id}`)
        }
        throw error
      }
      updateLeaf.run(message.id, sessionId)
      indexMessageFts(db, sessionId, message, bind.$blocks_json, true)
    })
  }

  function repairLeaf(sessionId: string): void {
    const session = selectSession.get(sessionId) as SessionRow | null
    if (!session || session.leaf_id == null) return
    const seen = new Set<string>()
    let id: string | null = session.leaf_id
    while (id) {
      if (seen.has(id)) throw new PersistError('unknown', 'message cycle')
      seen.add(id)
      const row = selectMessageById.get(id) as MessageRow | null
      if (!row) {
        updateLeaf.run(null, sessionId)
        return
      }
      if (row.active === 1) {
        if (id !== session.leaf_id) updateLeaf.run(id, sessionId)
        return
      }
      id = row.parent_id
    }
    updateLeaf.run(null, sessionId)
  }

  function readLeafPath(sessionId: string): Message[] {
    const session = selectSession.get(sessionId) as SessionRow | null
    if (!session) throw new PersistError('unknown', `session not found: ${sessionId}`)
    if (session.leaf_id == null) return []
    const byId = new Map(
      (selectMessagesBySession.all(sessionId) as MessageRow[]).map((row) => [row.id, row]),
    )
    const leaf = byId.get(session.leaf_id)
    if (!leaf) throw new PersistError('unknown', `leaf not found: ${session.leaf_id}`)

    let start: MessageRow | undefined = leaf
    const guard = new Set<string>()
    while (start && start.active !== 1) {
      if (guard.has(start.id)) throw new PersistError('unknown', 'message cycle')
      guard.add(start.id)
      if (start.parent_id == null) return []
      const parent = byId.get(start.parent_id)
      if (!parent) return []
      start = parent
    }
    if (!start || start.active !== 1) return []

    const chain: MessageRow[] = []
    const seen = new Set<string>()
    let node: MessageRow | undefined = start
    while (node && node.active === 1) {
      if (seen.has(node.id)) throw new PersistError('unknown', 'message cycle')
      seen.add(node.id)
      chain.push(node)
      if (node.parent_id == null) break
      const parent = byId.get(node.parent_id)
      if (!parent || parent.active !== 1) break
      node = parent
    }
    chain.reverse()
    return markStoredSummary(chain.map(messageFromRow), () => boundaryTexts(sessionId))
  }

  function boundaryTexts(sessionId: string): string[] {
    return selectBoundaries.all(sessionId).map((row) => row.summary)
  }

  function assistantPersistKind(
    message: Extract<Message, { role: 'assistant' }>,
  ): 'assistant' | 'tool_calls' {
    return hasToolUse(message) ? 'tool_calls' : 'assistant'
  }

  function existingAssistantPersistKind(row: MessageRow): 'assistant' | 'tool_calls' | undefined {
    if (row.role !== 'assistant') return undefined
    try {
      const blocks = JSON.parse(row.blocks_json) as Array<{ type?: string }>
      return blocks.some((block) => block.type === 'tool_use') ? 'tool_calls' : 'assistant'
    } catch {
      return 'assistant'
    }
  }

  function persistAssistantRow(
    sessionId: string,
    message: Extract<Message, { role: 'assistant' }>,
    kind: 'assistant' | 'tool_calls',
  ): void {
    if (assistantPersistKind(message) !== kind) {
      throw new PersistError(
        'unknown',
        kind === 'tool_calls'
          ? 'persistToolCalls requires tool_use'
          : 'persistAssistant cannot write tool_use',
      )
    }
    const existing = selectMessageById.get(message.id) as MessageRow | null
    if (existing) {
      if (existingAssistantPersistKind(existing) !== kind) {
        throw new PersistError('unknown', 'assistant row already persisted')
      }
      const bind = messageBind(sessionId, message)
      updateMessage.run(bind)
      indexMessageFts(db, sessionId, message, bind.$blocks_json, false)
      return
    }
    insertMessageRow(sessionId, message)
  }

  /** The incomplete row on the leaf path that stands in for the latest call with this id. */
  function incompleteRowId(sessionId: string, toolUseId: string): string | undefined {
    let found: string | undefined
    const seen = new Set<string>()
    let id = sessionLeafId(sessionId)
    while (id !== null && !seen.has(id)) {
      seen.add(id)
      const row = selectMessageById.get(id) as MessageRow | null
      if (!row || row.active !== 1) return undefined
      if (row.role === 'tool' && row.tool_use_id === toolUseId) {
        if (!isIncompleteResult(messageFromRow(row))) return undefined
        found = row.id
      } else if (row.role === 'assistant') {
        const message = messageFromRow(row)
        if (message.blocks.some((block) => block.type === 'tool_use' && block.id === toolUseId)) return found
      }
      id = row.parent_id
    }
    return undefined
  }

  const persistToolsTx = db.transaction(
    (sessionId: string, msgs: Array<Extract<Message, { role: 'tool' }>>) => {
      for (const msg of msgs) {
        const existing = selectMessageById.get(msg.id) as MessageRow | null
        const bind = messageBind(sessionId, msg)
        const replaced =
          existing || isIncompleteResult(msg) ? undefined : incompleteRowId(sessionId, msg.toolUseId)
        if (replaced !== undefined) {
          // In place, so a rewind of later turns cannot cut the path at this row.
          renameMessage.run(msg.id, replaced)
          reparentChildren.run(msg.id, sessionId, replaced)
          moveLeaf.run(msg.id, sessionId, replaced)
          unindexMessagesFts(db, [replaced])
        }
        if (existing || replaced !== undefined) {
          upsertTool.run(bind)
        } else {
          const parentId = sessionLeafId(sessionId)
          insertMessage.run({ ...bind, $parent_id: parentId })
          updateLeaf.run(msg.id, sessionId)
        }
        indexMessageFts(db, sessionId, msg, bind.$blocks_json, !existing)
      }
    },
  )

  const setRulesTx = db.transaction((sessionId: string, rules: PermissionRule[]) => {
    deleteRules.run(sessionId)
    for (const rule of rules) {
      insertRule.run(
        rule.id,
        sessionId,
        rule.tool,
        JSON.stringify(rule.spec),
        rule.behavior,
      )
    }
  })

  function insertBoundaryOnce(sessionId: string, generation: number, summary: string): void {
    try {
      insertBoundary.run(sessionId, generation, Date.now(), summary)
    } catch (error) {
      if (isUniqueConstraint(error)) {
        throw new PersistError('unknown', 'compact generation already used')
      }
      throw error
    }
  }

  const recordCompactTx = db.transaction(
    (sessionId: string, generation: number, summary: string, inactivatedIds: string[]) => {
      for (const id of inactivatedIds) {
        inactivateMessage.run(id)
      }
      repairLeaf(sessionId)
      insertBoundaryOnce(sessionId, generation, summary)
      bumpCompact.run(generation, Date.now(), sessionId)
    },
  )

  const spliceCompactTx = db.transaction(
    (
      sessionId: string,
      opts: {
        generation: number
        summaryText: string
        inserted: Message[]
        boundaryId: string | null
        dropIds?: string[]
      },
    ) => {
      const session = selectSession.get(sessionId) as SessionRow | null
      if (!session) throw new PersistError('unknown', `session not found: ${sessionId}`)
      assertCompactSpliceInserted(opts.inserted)
      assertNewMessageIds(opts.inserted, (id) => selectMessageById.get(id) != null)
      const path = readLeafPath(sessionId).map((message) => message.id)
      const pathIds = new Set(path)
      if (opts.boundaryId !== null && !pathIds.has(opts.boundaryId)) {
        throw new PersistError('unknown', 'compact boundary is not on this path')
      }
      const dropped = new Set(opts.dropIds)
      const kept = opts.boundaryId === null ? [] : path.slice(path.indexOf(opts.boundaryId))
      if ([...dropped].some((id) => !kept.includes(id, 1))) {
        throw new PersistError('unknown', 'compact can only drop rows after the boundary')
      }
      if (opts.boundaryId !== null) {
        throwIfCompactMovesBranch(
          opts.boundaryId,
          pathIds,
          selectMessagesBySession.all(sessionId) as MessageRow[],
        )
      }
      let parentId: string | null = null
      for (const message of opts.inserted) {
        const bind = messageBind(sessionId, message)
        try {
          insertMessage.run({ ...bind, $parent_id: parentId })
        } catch (error) {
          if (isUniqueConstraint(error)) {
            throw new PersistError('unknown', `duplicate message id ${message.id}`)
          }
          throw error
        }
        indexMessageFts(db, sessionId, message, bind.$blocks_json, true)
        parentId = message.id
      }
      const last = opts.inserted[opts.inserted.length - 1]
      if (!last) throw new PersistError('unknown', 'invalid compact splice')
      if (opts.boundaryId !== null) {
        updateParent.run(last.id, opts.boundaryId)
        if (dropped.size > 0) {
          let keptId = opts.boundaryId
          for (const id of kept.slice(1)) {
            if (dropped.has(id)) inactivateMessage.run(id)
            else {
              updateParent.run(keptId, id)
              keptId = id
            }
          }
          updateLeaf.run(keptId, sessionId)
          unindexMessagesFts(db, [...dropped])
        }
      } else {
        updateLeaf.run(last.id, sessionId)
      }
      insertBoundaryOnce(sessionId, opts.generation, opts.summaryText)
      bumpCompact.run(opts.generation, Date.now(), sessionId)
    },
  )

  function readActiveMessages(sessionId: string): Message[] {
    return readLeafPath(sessionId)
  }

  function readSession(sessionId: string) {
    const row = selectSession.get(sessionId) as SessionRow | null
    if (!row) throw new PersistError('unknown', `session not found: ${sessionId}`)
    const session = sessionFromRow(row)
    // Older versions could overwrite the counter with a stale session snapshot.
    const latest = selectLatestCompactGeneration.get(sessionId)?.generation
    if (latest != null) session.compactGeneration = Math.max(session.compactGeneration, latest)
    const active = readActiveMessages(sessionId)
    const open = new Set(listPendingAskRows(db, sessionId).map((ask) => ask.callId))
    return { session, active, messages: repairRoleAlternation(active, open) }
  }

  // One snapshot: another process may write between the queries.
  const readSessionTx = db.transaction(readSession)

  /** The session and everything below it, parents first. */
  function sessionTreeIds(sessionId: string): string[] {
    const ids = new Set([sessionId])
    for (const id of ids) {
      for (const child of selectChildIds.all(id) as Array<{ id: string }>) ids.add(child.id)
    }
    return [...ids]
  }

  function ancestorIds(session: SessionRow): string[] {
    const ids = new Set<string>()
    let id = session.parent_session_id
    while (id !== null && !ids.has(id)) {
      ids.add(id)
      id = (selectSession.get(id) as SessionRow | null)?.parent_session_id ?? null
    }
    return [...ids]
  }

  const store: SessionStore & { close(): void } = {
    async createSession(session) {
      await withWrite(async () => {
        try {
          insertSession.run(sessionBind(session))
        } catch (error) {
          if (isUniqueConstraint(error)) {
            throw new PersistError('unknown', `session exists: ${session.id}`)
          }
          throw error
        }
      })
    },

    async upsertSession(session) {
      await withWrite(async () => {
        upsertSessionSql.run(sessionBind(session))
      })
    },

    async updateSessionTodos(sessionId, todos) {
      await withWrite(async () => {
        const result = updateSessionTodosSql.run(JSON.stringify(todos), Date.now(), sessionId)
        if (result.changes === 0) {
          throw new PersistError('unknown', `session not found: ${sessionId}`)
        }
      })
    },

    async updateSessionTitle(sessionId, title) {
      await withWrite(async () => {
        const result = updateSessionTitleSql.run(title, Date.now(), sessionId)
        if (result.changes === 0) {
          throw new PersistError('unknown', `session not found: ${sessionId}`)
        }
      })
    },

    async appendStreamEvent(sessionId, event) {
      return withWrite(async () => beginImmediate(() => appendStreamEventRow(db, sessionId, event)))
    },

    async listStreamEventsAfter(sessionId, afterSeq) {
      try {
        return listStreamEventRowsAfter(db, sessionId, afterSeq)
      } catch (error) {
        throw toPersistError(error)
      }
    },

    async lastStreamSeq(sessionId) {
      try {
        return lastStreamSeqRow(db, sessionId)
      } catch (error) {
        throw toPersistError(error)
      }
    },

    async listSessions(filter?: SessionListFilter) {
      const where: string[] = []
      const params: Array<string | number> = []
      if (filter?.cwd !== undefined) {
        where.push('cwd = ?')
        params.push(filter.cwd)
      }
      if (filter && 'parentSessionId' in filter) {
        if (filter.parentSessionId === null) {
          where.push('parent_session_id IS NULL')
        } else if (filter.parentSessionId !== undefined) {
          where.push('parent_session_id = ?')
          params.push(filter.parentSessionId)
        }
      }
      let sql = 'SELECT * FROM sessions'
      if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`
      sql += ' ORDER BY updated_at DESC'
      if (filter?.limit !== undefined) {
        sql += ' LIMIT ?'
        params.push(filter.limit)
      }
      const rows = db.query(sql).all(...params) as SessionRow[]
      return rows.map(sessionFromRow)
    },

    async loadSession(sessionId, opts) {
      const holderId = opts?.lockHolderId
      if (holderId === undefined) {
        try {
          const { session, messages } = readSessionTx(sessionId)
          return { session, messages }
        } catch (error) {
          throw toPersistError(error)
        }
      }
      return withWrite(async () =>
        beginImmediate(() => {
          const { session, active, messages } = readSession(sessionId)
          const lock = selectLock.get(sessionId) as LockRow | null
          if (lock?.holder_id !== holderId) throw lockError(lock, Date.now())
          persistToolsTx(sessionId, addedTailResults(active, messages))
          return { session, messages }
        }),
      )
    },

    async loadMessages(sessionId) {
      try {
        const row = selectSession.get(sessionId) as SessionRow | null
        if (!row) {
          throw new PersistError('unknown', `session not found: ${sessionId}`)
        }
        return readActiveMessages(sessionId)
      } catch (error) {
        throw toPersistError(error)
      }
    },

    async listBoundaries(sessionId) {
      try {
        return boundaryTexts(sessionId)
      } catch (error) {
        throw toPersistError(error)
      }
    },

    async listActiveMessageIds(sessionId) {
      try {
        const row = selectSession.get(sessionId) as SessionRow | null
        if (!row) throw new PersistError('unknown', `session not found: ${sessionId}`)
        return (selectActiveIds.all(sessionId) as Array<{ id: string }>).map((item) => item.id)
      } catch (error) {
        throw toPersistError(error)
      }
    },

    async listBranchNodes(sessionId) {
      try {
        const row = selectSession.get(sessionId) as SessionRow | null
        if (!row) throw new PersistError('unknown', `session not found: ${sessionId}`)
        const rows = (selectMessagesBySession.all(sessionId) as MessageRow[]).filter(
          (item) => item.active === 1,
        )
        rows.sort((a, b) => {
          if (a.created_at !== b.created_at) return a.created_at - b.created_at
          if (a.id < b.id) return -1
          if (a.id > b.id) return 1
          return 0
        })
        return withoutNotesNodes(
          rows.map((item) => ({ message: messageFromRow(item), parentId: item.parent_id })),
        )
      } catch (error) {
        throw toPersistError(error)
      }
    },

    async branchAt(sessionId, messageId) {
      await withWrite(async () => {
        beginImmediate(() => {
          const session = selectSession.get(sessionId) as SessionRow | null
          if (!session) throw new PersistError('unknown', `session not found: ${sessionId}`)
          const row = selectMessageById.get(messageId) as MessageRow | null
          if (!row || row.session_id !== sessionId || row.active !== 1) {
            throw new PersistError('unknown', 'message is not on this session')
          }
          updateLeaf.run(messageId, sessionId)
        })
      })
      return readLeafPath(sessionId)
    },

    async deleteSession(sessionId) {
      await withWrite(async () =>
        beginImmediate(() => {
          const row = selectSession.get(sessionId) as SessionRow | null
          if (!row) throw new PersistError('unknown', `session not found: ${sessionId}`)
          const tree = sessionTreeIds(sessionId)
          const now = Date.now()
          // A child runs under the lock of the session that started it.
          for (const id of [...tree, ...ancestorIds(row)]) {
            const lock = selectLock.get(id) as LockRow | null
            if (lock && lock.expires_at >= now) throw lockError(lock, now)
          }
          for (const id of tree.reverse()) {
            try {
              deleteFtsBySession.run(id)
            } catch {
              /* FTS is fail-open */
            }
            deleteMessagesBySession.run(id)
            deleteBoundariesBySession.run(id)
            deleteRules.run(id)
            deletePendingAsksBySession.run(id)
            deleteStreamEventsBySession(db, id)
            deleteSessionRow.run(id)
          }
        }),
      )
    },

    async upsertPendingAsk(row) {
      await withWrite(async () => {
        upsertPendingAskRow(db, row)
      })
    },

    async listPendingAsks(sessionId) {
      return listPendingAskRows(db, sessionId)
    },

    async getPendingAsk(callId) {
      return getPendingAskRow(db, callId)
    },

    async deletePendingAsk(callId) {
      await withWrite(async () => {
        deletePendingAskRow(db, callId)
      })
    },

    async persistUser(sessionId, message) {
      await withWrite(async () => {
        insertMessageRow(sessionId, message)
      })
    },

    async persistAssistant(sessionId, message) {
      await withWrite(async () => {
        persistAssistantRow(sessionId, message, 'assistant')
      })
    },

    async persistToolCalls(sessionId, message) {
      await withWrite(async () => {
        persistAssistantRow(sessionId, message, 'tool_calls')
      })
    },

    async persistToolResults(sessionId, msgs) {
      if (msgs.length === 0) return
      await withWrite(async () => {
        // Wait for the writer before reading the leaf or existing results.
        // In WAL mode, a deferred read transaction may fail immediately when upgraded to a writer.
        persistToolsTx.immediate(sessionId, msgs)
      })
    },

    async setPermissionRules(sessionId, rules) {
      await withWrite(async () => {
        setRulesTx(sessionId, rules)
      })
    },

    async listPermissionRules(sessionId) {
      const rows = selectRules.all(sessionId) as RuleRow[]
      return rows.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        tool: row.tool,
        spec: JSON.parse(row.spec_json) as unknown,
        behavior: row.behavior as PermissionRule['behavior'],
      }))
    },

    async recordCompact(sessionId, generation, summary, inactivatedIds) {
      await withWrite(async () => {
        recordCompactTx(sessionId, generation, summary, inactivatedIds)
        unindexMessagesFts(db, inactivatedIds)
      })
    },

    async spliceCompactPath(sessionId, opts) {
      await withWrite(async () => {
        spliceCompactTx(sessionId, opts)
      })
    },

    async recordCompactAndUpsertSession(opts) {
      await withWrite(async () =>
        beginImmediate(() => {
          const sessionId = opts.session.id
          if (opts.inactivatedIds.length > 0) {
            recordCompactTx(
              sessionId,
              opts.generation,
              opts.summary ?? 'rewind',
              opts.inactivatedIds,
            )
            unindexMessagesFts(db, opts.inactivatedIds)
          }
          upsertSessionSql.run(sessionBind(opts.session))
        }),
      )
    },

    async clearConversation(opts) {
      await withWrite(async () =>
        beginImmediate(() => {
          const sessionId = opts.session.id
          if (opts.inactivatedIds.length > 0) {
            recordCompactTx(sessionId, opts.generation, 'clear', opts.inactivatedIds)
            unindexMessagesFts(db, opts.inactivatedIds)
          }
          deletePendingAsksBySession.run(sessionId)
          deleteStreamEventsBySession(db, sessionId)
          const mailRows = selectMail.all(sessionId) as Array<{ id: number; body: string }>
          for (const row of mailRows) deleteMailByIds.run(row.id)
          upsertSessionSql.run(sessionBind(opts.session))
        }),
      )
    },

    async enqueueAgentMail(parentSessionId, text) {
      await withWrite(async () => {
        insertMail.run(parentSessionId, Date.now(), clipAgentMailBody(text))
      })
    },

    async peekAgentMail(parentSessionId) {
      const rows = selectMail.all(parentSessionId) as Array<{ id: number; body: string }>
      return rows.map((row) => row.body)
    },

    async drainAgentMail(parentSessionId) {
      return withWrite(async () =>
        beginImmediate(() => {
          const rows = selectMail.all(parentSessionId) as Array<{ id: number; body: string }>
          for (const row of rows) deleteMailByIds.run(row.id)
          return rows.map((row) => row.body)
        }),
      )
    },

    async acquireSessionLock(sessionId, opts) {
      await withWrite(async () => {
        beginImmediate(() => {
          const now = Date.now()
          const ttl = opts.ttlMs ?? SESSION_LOCK_TTL_MS
          deleteExpiredLock.run(sessionId, now)
          const row = selectLock.get(sessionId) as LockRow | null
          if (row && row.holder_id !== opts.holderId) throw lockError(row, now)
          sessionLeafId(sessionId) // throws when there is no such session
          upsertLock.run(
            sessionId,
            opts.holderId,
            process.pid,
            opts.holderName,
            now,
            now + ttl,
          )
        })
      })
    },

    async renewSessionLock(sessionId, holderId, ttlMs) {
      await withWrite(async () => {
        beginImmediate(() => {
          const now = Date.now()
          const row = selectLock.get(sessionId) as LockRow | null
          if (!row || row.holder_id !== holderId) throw lockError(row, now)
          updateLockExpiry.run(now + (ttlMs ?? SESSION_LOCK_TTL_MS), sessionId, holderId)
        })
      })
    },

    async releaseSessionLock(sessionId, holderId) {
      await withWrite(async () => {
        deleteLock.run(sessionId, holderId)
      })
    },

    withWrite,

    search(query, opts) {
      try {
        return searchMessages(db, query, opts)
      } catch {
        return []
      }
    },

    close() {
      db.close()
    },
  }

  sqliteStoreDbs.set(store, db)
  return store
}
