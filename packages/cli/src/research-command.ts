import { openResearchStore, type ResearchReport } from '@ravenclaw/core'
import {
  lastSessionResearchError,
  researchDbPath,
  researchRetentionCutoff,
  sessionResearchEnabled,
} from './research-runtime'

const USAGE = 'usage: raven research status | report [--since <days>d] | purge <session-id>'
const DAY_MS = 24 * 60 * 60 * 1_000

type CommandResult = { code: 0 | 1 | 2; text: string }

export function runResearchCommand(
  input?: string,
  options: { since?: string | undefined; home?: string; path?: string; now?: number } = {},
): CommandResult {
  const [command, sessionId, ...extra] = input?.trim().split(/\s+/) ?? []
  if (
    extra.length > 0 ||
    (options.since !== undefined && command !== 'report') ||
    (command !== 'status' && command !== 'report' && command !== 'purge') ||
    (command === 'purge' ? !validSessionId(sessionId) : sessionId !== undefined)
  ) {
    return { code: 2, text: USAGE }
  }

  const days = options.since === undefined ? undefined : parseDays(options.since)
  if (options.since !== undefined && days === undefined) {
    return { code: 2, text: '--since requires a positive number of days, for example 7d' }
  }

  const path = options.path ?? researchDbPath()
  if (command === 'purge' && sessionId !== undefined) {
    try {
      const deleted = deleteSessionResearch(sessionId, path)
      const text = deleted
        ? `Purged research records for ${sessionId}. Collection is closed for this session.`
        : 'No research store has been created.'
      return { code: 0, text }
    } catch {
      return {
        code: 1,
        text: `Could not purge research records for ${sessionId}.\nRetry with raven research purge ${sessionId}`,
      }
    }
  }

  const now = options.now ?? Date.now()
  const retentionCutoff = researchRetentionCutoff(now)
  const cutoff = days === undefined ? retentionCutoff : Math.max(retentionCutoff, now - days * DAY_MS)
  let status: string[] = []
  try {
    if (command === 'status') {
      status = [
        `Session collection: ${sessionResearchEnabled(options.home) ? 'on' : 'off'} (local TUI)`,
        `Research store: ${path}`,
        `Retention: ${(now - retentionCutoff) / DAY_MS} days`,
        `Recent recording errors: ${lastSessionResearchError(options.home) ? 'recorded in runtime logs' : 'none in runtime logs'}`,
      ]
    }
    const store = openResearchStore(path, { create: false })
    if (store === undefined) {
      const lines = command === 'status'
        ? status
        : formatReport({
          startedTurns: 0,
          unknownTurns: 0,
          unknownTurnsWithLaterTurn: 0,
          repeatedFailureTurns: 0,
          toolTurns: 0,
          endReasons: {},
          modelOutcomes: {},
          toolOutcomes: {},
          samples: [],
        }, cutoff, now)
      return { code: 0, text: [...lines, 'No research store has been created.'].join('\n') }
    }
    try {
      store.prune(retentionCutoff)
      const report = store.report(cutoff)
      const lines = command === 'status'
        ? [...status, `Retained turns: ${report.startedTurns}`, ...unknownEndLines(report)]
        : formatReport(report, cutoff, now)
      return { code: 0, text: lines.join('\n') }
    } finally {
      store.close()
    }
  } catch {
    return { code: 1, text: [...status, 'Could not read or prune the research store.'].join('\n') }
  }
}

export function deleteSessionResearch(sessionId: string, path = researchDbPath()): boolean {
  const store = openResearchStore(path, { create: false })
  if (store === undefined) return false
  try {
    store.deleteSession(sessionId)
    return true
  } finally {
    store.close()
  }
}

function validSessionId(value: string | undefined): boolean {
  return value !== undefined && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}

function parseDays(value: string): number | undefined {
  if (!/^\d+d$/.test(value)) return undefined
  const days = Number(value.slice(0, -1))
  return days > 0 && Number.isSafeInteger(days) ? days : undefined
}

function formatWindow(cutoff: number, now: number): string {
  return `Window: ${new Date(cutoff).toISOString()} to ${new Date(now).toISOString()}`
}

function formatCounts(counts: Record<string, number | undefined>): string {
  return Object.entries(counts)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, count]) => `${name} ${count}`)
    .join(', ') || 'none'
}

function unknownEndLines(report: ResearchReport): string[] {
  return [
    `End unknown: ${report.unknownTurns}`,
    `End unknown with a later turn in the same session: ${report.unknownTurnsWithLaterTurn}`,
  ]
}

function formatReport(report: ResearchReport, cutoff: number, now: number): string[] {
  return [
    formatWindow(cutoff, now),
    `Started turns: ${report.startedTurns}`,
    ...unknownEndLines(report),
    `Repeated execution failures: ${report.repeatedFailureTurns}/${report.toolTurns} turns that executed tools`,
    `Engine end reasons: ${formatCounts(report.endReasons)}`,
    `Model attempts: ${formatCounts(report.modelOutcomes)}`,
    `Tool outcomes: ${formatCounts(report.toolOutcomes)}`,
    'Representative cases (session ID, turn ID):',
    ...(report.samples.length === 0
      ? ['  none']
      : report.samples.map(({ sessionId, turnId }) => `  ${sessionId}  ${turnId}`)),
  ]
}
