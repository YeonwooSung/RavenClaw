import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openResearchStore } from '@ravenclaw/core'
import { runResearchCommand } from './research-command'

const NOW = Date.UTC(2026, 10, 30)
const DAY_MS = 24 * 60 * 60 * 1_000

function location() {
  const home = mkdtempSync(join(tmpdir(), 'raven-research-cmd-'))
  return { home, path: join(home, 'session', 'research.db'), now: NOW }
}

describe('raven research', () => {
  test('status, report, and purge do not create a missing research store', () => {
    const options = location()
    expect(runResearchCommand('status', options)).toMatchObject({ code: 0 })
    expect(runResearchCommand('report', options).text).toContain('0/0 turns that executed tools')
    expect(runResearchCommand('purge session-id', options)).toEqual({
      code: 0,
      text: 'No research store has been created.',
    })
    expect(existsSync(options.path)).toBe(false)
  })

  test('validates arguments before accessing storage', () => {
    const options = location()
    expect(runResearchCommand('status extra', options).code).toBe(2)
    expect(runResearchCommand('purge ..', options).code).toBe(2)
    expect(runResearchCommand('report', { ...options, since: '0d' }).code).toBe(2)
    expect(runResearchCommand('report', { ...options, since: '6w' }).code).toBe(2)
    expect(runResearchCommand('status', { ...options, since: '7d' }).code).toBe(2)
    expect(existsSync(options.path)).toBe(false)
  })

  test('reports tool failures, retry counts, and unknown turns inside the retained window', () => {
    const options = location()
    const store = openResearchStore(options.path)!
    const turn = {
      sessionId: 'session-a', turnId: 'turn-a', requestMessageId: 'message-a',
      projectId: 'project', version: 'test', startedAt: NOW - DAY_MS,
    }
    const failed = store.startTurn(turn)!
    store.startTurn({ ...turn, turnId: 'turn-unknown', startedAt: turn.startedAt - 1 })
    store.startTurn({ ...turn, turnId: 'turn-old', startedAt: NOW - 15 * DAY_MS })
    store.modelAttempt(failed, { round: 1, attempt: 1, model: 'test', outcome: 'retry' })
    store.toolResult(failed, { round: 1, tool: 'Read', executed: true, outcome: 'execution_error' })
    store.toolResult(failed, { round: 2, tool: 'Read', executed: true, outcome: 'execution_error' })
    store.toolResult(failed, { round: 2, tool: 'Edit', executed: false, outcome: 'permission_denied' })
    store.finishTurn(failed, 'max_rounds', NOW)
    store.close()

    const report = runResearchCommand('report', { ...options, since: '90d' })
    expect(report.code).toBe(0)
    expect(report.text).toContain('Window: 2026-11-16T00:00:00.000Z')
    expect(report.text).toContain('Started turns: 2')
    expect(report.text).toContain('End unknown: 1')
    expect(report.text).toContain('End unknown with a later turn in the same session: 1')
    expect(report.text).toContain('Repeated execution failures: 1/1 turns that executed tools')
    expect(report.text).toContain('Engine end reasons: max_rounds 1')
    expect(report.text).toContain('Model attempts: retry 1')
    expect(report.text).toContain('Tool outcomes: execution_error 2, permission_denied 1')
    expect(report.text).toContain('session-a  turn-a')
    expect(report.text).not.toContain('message-a')
    expect(runResearchCommand('report', { ...options, since: '1d' }).text).toContain('Window: 2026-11-29')
    const persisted = openResearchStore(options.path, { create: false })!
    expect(persisted.report(0).startedTurns).toBe(2)
    persisted.close()
  })
})
