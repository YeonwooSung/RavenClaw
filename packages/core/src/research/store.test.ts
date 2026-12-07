import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openResearchStore, type ResearchStore } from './store'
import type { ResearchTurnHandle } from './types'

let directory: string
let path: string
let openStores: ResearchStore[]

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'raven-research-'))
  path = join(directory, 'session', 'research.db')
  openStores = []
})

afterEach(() => {
  for (const store of openStores) store.close()
  rmSync(directory, { recursive: true, force: true })
})

function open(create = true): ResearchStore {
  const store = openResearchStore(path, { create })
  if (!store) throw new Error('Missing research store')
  openStores.push(store)
  return store
}

function start(
  store: ResearchStore,
  turnId: string,
  startedAt: number,
  sessionId = 'session-one',
): ResearchTurnHandle {
  const handle = store.startTurn({
    sessionId, turnId, projectId: 'project', version: 'test',
    requestMessageId: `request-${turnId}`, startedAt,
  })
  if (!handle) throw new Error('Expected turn to be tracked')
  return handle
}

describe('research store', () => {
  test('opens only an existing database on demand and creates private files', () => {
    expect(openResearchStore(path, { create: false })).toBeUndefined()
    expect(existsSync(join(directory, 'session'))).toBe(false)
    open()
    expect(open(false).report(0).startedTurns).toBe(0)
    if (process.platform !== 'win32') {
      expect(statSync(join(directory, 'session')).mode & 0o777).toBe(0o700)
      expect(statSync(path).mode & 0o777).toBe(0o600)
    }
  })

  test('counts started and unfinished turns and distinguishes retries, fallback, and cancel', () => {
    const store = open()
    const recovered = start(store, 'recovered', 1000)
    store.modelAttempt(recovered, { round: 1, attempt: 1, model: 'primary', outcome: 'retry' })
    store.modelAttempt(recovered, { round: 1, attempt: 2, model: 'primary', outcome: 'fallback' })
    store.modelAttempt(recovered, { round: 1, attempt: 3, model: 'backup', outcome: 'completed' })
    store.finishTurn(recovered, 'completed', 1010)
    store.finishTurn(recovered, 'cancelled', 1020)
    const cancelled = start(store, 'cancelled', 2000)
    store.modelAttempt(cancelled, { round: 1, attempt: 1, model: 'primary', outcome: 'cancelled' })
    store.finishTurn(cancelled, 'cancelled', 2010)
    start(store, 'unfinished', 3000)

    expect(open(false).report(0)).toMatchObject({
      startedTurns: 3,
      unknownTurns: 1,
      endReasons: { completed: 1, cancelled: 1 },
      modelOutcomes: { retry: 1, fallback: 1, completed: 1, cancelled: 1 },
    })
    expect(store.report(2000)).toMatchObject({
      startedTurns: 2,
      unknownTurns: 1,
      endReasons: { cancelled: 1 },
      modelOutcomes: { cancelled: 1 },
    })
  })

  test('counts repeated execution failures once per turn and keeps outcomes distinct', () => {
    const store = open()
    const repeated = start(store, 'repeated', 1000)
    for (const tool of ['read', 'write']) {
      for (const round of [1, 2]) {
        store.toolResult(repeated, { round, tool, outcome: 'execution_error', executed: true })
      }
    }
    const denied = start(store, 'denied', 2000)
    store.toolResult(denied, { round: 1, tool: 'read', outcome: 'permission_denied', executed: false })
    store.toolResult(denied, { round: 2, tool: 'read', outcome: 'execution_error', executed: false })
    store.toolResult(denied, { round: 3, tool: 'read', outcome: 'execution_error', executed: false })
    const differentTools = start(store, 'different', 3000)
    store.toolResult(differentTools, { round: 1, tool: 'read', outcome: 'execution_error', executed: true })
    store.toolResult(differentTools, { round: 2, tool: 'write', outcome: 'execution_error', executed: true })
    store.toolResult(differentTools, { round: 3, tool: 'read', outcome: 'cancelled', executed: true })

    expect(store.report(0)).toMatchObject({
      startedTurns: 3,
      toolTurns: 2,
      repeatedFailureTurns: 1,
      toolOutcomes: { execution_error: 8, permission_denied: 1, cancelled: 1 },
      samples: [{ sessionId: 'session-one', turnId: 'repeated' }],
    })
    expect(store.report(1001)).toMatchObject({ toolTurns: 1, repeatedFailureTurns: 0, samples: [] })
  })

  test('reports historical missing ends with later turns without assigning an end reason', () => {
    const store = open()
    start(store, 'older-open', 1000)
    start(store, 'only-open', 1200, 'session-two')
    const newer = start(store, 'newer', 1500)
    store.finishTurn(newer, 'turn_error', 2000)
    expect(store.report(0)).toMatchObject({
      startedTurns: 3,
      unknownTurns: 2,
      unknownTurnsWithLaterTurn: 1,
      endReasons: { turn_error: 1 },
    })
    expect(open(false).report(1200)).toMatchObject({ unknownTurns: 1, unknownTurnsWithLaterTurn: 0 })
  })

  test('clear and delete reject stale records across independent connections', () => {
    const writer = open()
    const admin = open(false)
    const before = start(writer, 'before', 1000)
    const other = start(writer, 'other', 1000, 'session-two')
    admin.clearSession(before.sessionId)
    writer.finishTurn(before, 'completed', 1100)
    writer.modelAttempt(before, { round: 1, attempt: 1, model: 'primary', outcome: 'completed' })
    writer.toolResult(before, { round: 1, tool: 'read', outcome: 'success', executed: true })
    const after = start(writer, 'after', 1200)
    expect(after.generation).toBeGreaterThan(before.generation)
    expect(admin.report(0)).toMatchObject({ startedTurns: 2, toolTurns: 0, modelOutcomes: {} })
    admin.deleteSession(before.sessionId)
    admin.clearSession(before.sessionId)
    writer.finishTurn(after, 'completed', 1300)
    expect(writer.startTurn({
      sessionId: before.sessionId, turnId: 'after-delete', projectId: 'project',
      version: 'test', requestMessageId: 'request-after-delete', startedAt: 1400,
    })).toBeUndefined()
    writer.finishTurn(other, 'completed', 1500)
    expect(admin.report(0)).toMatchObject({ startedTurns: 1, endReasons: { completed: 1 } })
  })

  test('retention removes turn and child rows together', () => {
    const store = open()
    const old = start(store, 'old', 1000)
    store.modelAttempt(old, { round: 1, attempt: 1, model: 'primary', outcome: 'completed' })
    store.toolResult(old, { round: 1, tool: 'read', outcome: 'success', executed: true })
    start(store, 'new', 2000)
    store.prune(2000)
    const direct = new Database(path, { readonly: true })
    try {
      expect(direct.query('SELECT * FROM model_attempts').all()).toHaveLength(0)
      expect(direct.query('SELECT * FROM tool_results').all()).toHaveLength(0)
    } finally {
      direct.close()
    }
    expect(store.report(0)).toMatchObject({ startedTurns: 1, unknownTurns: 1, toolTurns: 0 })
  })
})
