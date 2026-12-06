import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Database } from 'bun:sqlite'

export const INIT_SQL = readFileSync(
  join(import.meta.dir, '../migrations/001_init.sql'),
  'utf8',
)

export const FTS5_SQL = readFileSync(
  join(import.meta.dir, '../migrations/002_fts5.sql'),
  'utf8',
)

export const AGENT_MAIL_SQL = readFileSync(
  join(import.meta.dir, '../migrations/003_agent_mail.sql'),
  'utf8',
)

export const DELIVERIES_SQL = readFileSync(
  join(import.meta.dir, '../migrations/004_deliveries.sql'),
  'utf8',
)

export const PENDING_ASKS_SQL = readFileSync(
  join(import.meta.dir, '../migrations/005_pending_asks.sql'),
  'utf8',
)

export const READ_MTIME_SQL = readFileSync(
  join(import.meta.dir, '../migrations/006_read_mtime.sql'),
  'utf8',
)

export const SESSION_TODOS_SQL = readFileSync(
  join(import.meta.dir, '../migrations/007_session_todos.sql'),
  'utf8',
)

export const SESSION_JOB_SQL = readFileSync(
  join(import.meta.dir, '../migrations/008_session_job.sql'),
  'utf8',
)

export const STREAM_EVENTS_SQL = readFileSync(
  join(import.meta.dir, '../migrations/009_stream_events.sql'),
  'utf8',
)

export const SESSION_HOST_STATE_SQL = readFileSync(
  join(import.meta.dir, '../migrations/010_session_host_state.sql'),
  'utf8',
)

export const PENDING_RESET_SHA_SQL = readFileSync(
  join(import.meta.dir, '../migrations/011_pending_reset_sha.sql'),
  'utf8',
)

export const MESSAGE_PARENT_SQL = readFileSync(
  join(import.meta.dir, '../migrations/012_message_parent.sql'),
  'utf8',
)

const MIGRATIONS: Array<{ version: number; sql: string }> = [
  { version: 1, sql: INIT_SQL },
  { version: 2, sql: FTS5_SQL },
  { version: 3, sql: AGENT_MAIL_SQL },
  { version: 4, sql: DELIVERIES_SQL },
  { version: 5, sql: PENDING_ASKS_SQL },
  { version: 6, sql: READ_MTIME_SQL },
  { version: 7, sql: SESSION_TODOS_SQL },
  { version: 8, sql: SESSION_JOB_SQL },
  { version: 9, sql: STREAM_EVENTS_SQL },
  { version: 10, sql: SESSION_HOST_STATE_SQL },
  { version: 11, sql: PENDING_RESET_SHA_SQL },
  { version: 12, sql: MESSAGE_PARENT_SQL },
  { version: 13, sql: readFileSync(join(import.meta.dir, '../migrations/013_external_file_approvals.sql'), 'utf8') },
]

function currentSchemaVersion(db: Database): number {
  const exists = db
    .query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get() as { ok: number } | null
  if (!exists) return 0
  const row = db
    .query("SELECT value FROM meta WHERE key = 'schema_version'")
    .get() as { value: string } | null
  if (!row) return 0
  const n = Number(row.value)
  return Number.isFinite(n) ? n : 0
}

export function applyMigrations(db: Database): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    let version = currentSchemaVersion(db)
    for (const migration of MIGRATIONS) {
      if (migration.version <= version) continue
      db.exec(migration.sql)
      db.query(
        `INSERT INTO meta (key, value) VALUES ('schema_version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(String(migration.version))
      version = migration.version
    }
    if (version < 1) {
      db.query(
        `INSERT INTO meta (key, value) VALUES ('schema_version', '1')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run()
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
