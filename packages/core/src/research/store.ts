import { Database } from 'bun:sqlite'
import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  ResearchModelAttempt,
  ResearchReport,
  ResearchToolResult,
  ResearchTurnEndReason,
  ResearchTurnHandle,
  ResearchTurnObserver,
  ResearchTurnStart,
} from './types'

export const RESEARCH_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

const APPLICATION_ID = 0x52565345
const SCHEMA_VERSION = 1
const SAMPLE_LIMIT = 10

export interface ResearchStore extends Omit<ResearchTurnObserver, 'startTurn'> {
  startTurn(input: ResearchTurnStart): ResearchTurnHandle | undefined
  deleteSession(sessionId: string): void
  prune(cutoff: number): void
  report(since: number): ResearchReport
  close(): void
}

const SCHEMA = `
  CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE turns (
    turn_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id),
    generation INTEGER NOT NULL,
    request_message_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    version TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT
  );
  CREATE INDEX turns_by_session ON turns(session_id);
  CREATE INDEX turns_by_start ON turns(started_at);
  CREATE TABLE model_attempts (
    turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
    round INTEGER NOT NULL,
    attempt INTEGER NOT NULL,
    model TEXT NOT NULL,
    outcome TEXT NOT NULL,
    PRIMARY KEY (turn_id, round, attempt)
  );
  CREATE TABLE tool_results (
    turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
    round INTEGER NOT NULL,
    tool TEXT NOT NULL,
    outcome TEXT NOT NULL,
    executed INTEGER NOT NULL
  );
  CREATE INDEX tool_results_by_turn ON tool_results(turn_id);
`

export function openResearchStore(
  path: string,
  { create = true }: { create?: boolean } = {},
): ResearchStore | undefined {
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (existing && !existing.isFile()) throw new Error('Research database path is not a regular file')
  if (!existing) {
    if (!create) return undefined
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    try {
      closeSync(openSync(path, 'wx', 0o600))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }

  const db = new Database(path, { readwrite: true, create: false })
  try {
    db.run('PRAGMA busy_timeout = 50; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;')
    if (create) {
      db.transaction(() => {
        const app = db.query<{ application_id: number }, []>('PRAGMA application_id').get()
        const hasTables = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' LIMIT 1").get()
        if (app?.application_id === 0 && !hasTables) {
          db.run(SCHEMA)
          db.run(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION};`)
        }
        assertResearchSchema(db)
      }).immediate()
      db.run('PRAGMA journal_mode = WAL;')
    } else {
      assertResearchSchema(db)
    }
    return createStore(db)
  } catch (error) {
    db.close()
    throw error
  }
}

function assertResearchSchema(db: Database): void {
  const app = db.query<{ application_id: number }, []>('PRAGMA application_id').get()
  const schema = db.query<{ user_version: number }, []>('PRAGMA user_version').get()
  if (app?.application_id !== APPLICATION_ID || schema?.user_version !== SCHEMA_VERSION) {
    throw new Error('Unsupported research database format')
  }
}

function createStore(db: Database): ResearchStore {
  const insertSession = db.query('INSERT OR IGNORE INTO sessions (session_id) VALUES (?)')
  const activeSession = db.query<{ generation: number }, [string]>(
    'SELECT generation FROM sessions WHERE session_id = ? AND deleted = 0',
  )
  const insertTurn = db.query(`
    INSERT INTO turns (turn_id, session_id, generation, request_message_id, project_id, version, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(turn_id) DO NOTHING
  `)
  const turn = db.query<{ session_id: string; generation: number }, [string]>(
    'SELECT session_id, generation FROM turns WHERE turn_id = ?',
  )
  const openTurn = 'WHERE turn_id = ? AND session_id = ? AND generation = ? AND ended_at IS NULL'
  const insertModelAttempt = db.query(`
    INSERT INTO model_attempts (turn_id, round, attempt, model, outcome)
    SELECT turn_id, ?, ?, ?, ? FROM turns ${openTurn}
    ON CONFLICT(turn_id, round, attempt) DO NOTHING
  `)
  const insertToolResult = db.query(`
    INSERT INTO tool_results (turn_id, round, tool, outcome, executed)
    SELECT turn_id, ?, ?, ?, ? FROM turns ${openTurn}
  `)
  const finish = db.query(`UPDATE turns SET end_reason = ?, ended_at = ? ${openTurn}`)

  const startTurn = db.transaction((input: ResearchTurnStart): ResearchTurnHandle | undefined => {
    insertSession.run(input.sessionId)
    const session = activeSession.get(input.sessionId)
    if (!session) return undefined
    insertTurn.run(
      input.turnId, input.sessionId, session.generation, input.requestMessageId,
      input.projectId, input.version, input.startedAt,
    )
    const record = turn.get(input.turnId)
    if (record?.session_id !== input.sessionId || record.generation !== session.generation) {
      return undefined
    }
    return { sessionId: input.sessionId, turnId: input.turnId, generation: session.generation }
  })
  const removeSessionTurns = db.transaction((sessionId: string, deleted: number) => {
    db.run(`
      INSERT INTO sessions (session_id, generation, deleted) VALUES (?, 1, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        generation = sessions.generation + 1,
        deleted = MAX(sessions.deleted, excluded.deleted)
    `, [sessionId, deleted])
    db.run('DELETE FROM turns WHERE session_id = ?', [sessionId])
  })
  const report = db.transaction((since: number) => readReport(db, since))

  return {
    startTurn: (input) => startTurn.immediate(input),
    modelAttempt(handle, event) {
      insertModelAttempt.run(
        event.round, event.attempt, event.model, event.outcome,
        handle.turnId, handle.sessionId, handle.generation,
      )
    },
    toolResult(handle, event) {
      insertToolResult.run(
        event.round, event.tool, event.outcome, Number(event.executed),
        handle.turnId, handle.sessionId, handle.generation,
      )
    },
    finishTurn(handle, reason, endedAt) {
      finish.run(reason, endedAt, handle.turnId, handle.sessionId, handle.generation)
    },
    clearSession: (sessionId) => removeSessionTurns.immediate(sessionId, 0),
    deleteSession: (sessionId) => removeSessionTurns.immediate(sessionId, 1),
    prune(cutoff) {
      db.run('DELETE FROM turns WHERE started_at < ?', [cutoff])
    },
    report,
    close: () => db.close(),
  }
}

function readReport(db: Database, since: number): ResearchReport {
  const endReasons: ResearchReport['endReasons'] = {}
  let startedTurns = 0
  let unknownTurns = 0
  for (const row of db.query<{ reason: ResearchTurnEndReason | null; count: number }, [number]>(`
    SELECT end_reason AS reason, COUNT(*) AS count
    FROM turns WHERE started_at >= ? GROUP BY end_reason
  `).all(since)) {
    startedTurns += row.count
    if (row.reason === null) unknownTurns = row.count
    else endReasons[row.reason] = row.count
  }
  const unknownTurnsWithLaterTurn = db.query<{ count: number }, [number]>(`
    SELECT COUNT(*) AS count FROM turns AS earlier
    WHERE earlier.started_at >= ? AND earlier.ended_at IS NULL
    AND EXISTS (
      SELECT 1 FROM turns AS later
      WHERE later.session_id = earlier.session_id AND later.generation = earlier.generation
      AND later.started_at > earlier.started_at
    )
  `).get(since)?.count ?? 0

  const toolOutcomes: ResearchReport['toolOutcomes'] = {}
  for (const row of db.query<{ outcome: ResearchToolResult['outcome']; count: number }, [number]>(`
    SELECT tool_results.outcome, COUNT(*) AS count
    FROM turns JOIN tool_results USING (turn_id) WHERE started_at >= ?
    GROUP BY tool_results.outcome
  `).all(since)) {
    toolOutcomes[row.outcome] = row.count
  }

  const modelOutcomes: ResearchReport['modelOutcomes'] = {}
  for (const row of db.query<{ outcome: ResearchModelAttempt['outcome']; count: number }, [number]>(`
    SELECT model_attempts.outcome, COUNT(*) AS count
    FROM turns JOIN model_attempts USING (turn_id) WHERE started_at >= ?
    GROUP BY model_attempts.outcome
  `).all(since)) {
    modelOutcomes[row.outcome] = row.count
  }

  const toolTurns = db.query<{ count: number }, [number]>(`
    SELECT COUNT(*) AS count FROM turns WHERE started_at >= ?
    AND EXISTS (SELECT 1 FROM tool_results WHERE tool_results.turn_id = turns.turn_id AND executed = 1)
  `).get(since)?.count ?? 0

  const repeated = db.query<{ sessionId: string; turnId: string; count: number }, [number, number]>(`
    WITH repeat_turns AS (
      SELECT DISTINCT turns.turn_id, session_id, started_at
      FROM turns JOIN tool_results USING (turn_id)
      WHERE started_at >= ? AND executed = 1 AND outcome = 'execution_error'
      GROUP BY turns.turn_id, tool HAVING COUNT(*) >= 2
    )
    SELECT session_id AS sessionId, turn_id AS turnId, COUNT(*) OVER () AS count
    FROM repeat_turns ORDER BY started_at DESC, turn_id DESC LIMIT ?
  `).all(since, SAMPLE_LIMIT)
  return {
    startedTurns,
    toolTurns,
    repeatedFailureTurns: repeated[0]?.count ?? 0,
    unknownTurns,
    unknownTurnsWithLaterTurn,
    endReasons,
    toolOutcomes,
    modelOutcomes,
    samples: repeated.map(({ sessionId, turnId }) => ({ sessionId, turnId })),
  }
}
