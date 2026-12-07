import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  loadDotEnv,
  openResearchStore,
  ravenclawHome,
  readPackageVersion,
  RESEARCH_RETENTION_MS,
  type ResearchStore,
  type ResearchTurnObserver,
} from '@ravenclaw/core'

const COLLECT_ENV = 'RAVENCLAW_EXPERIMENT_SESSION_COLLECT'
const COLLECTION_ERROR = 'research_collection_error'
const DAY_MS = 24 * 60 * 60 * 1000
const VERSION = readPackageVersion(import.meta.url)
const WARNING = 'Session research recording failed. See raven research status.'

export function sessionResearchEnabled(home = ravenclawHome()): boolean {
  const processValue = process.env[COLLECT_ENV]
  if (processValue !== undefined) return processValue === 'true'
  try {
    return loadDotEnv(readFileSync(join(home, '.env'), 'utf8'))[COLLECT_ENV] === 'true'
  } catch {
    return false
  }
}

export function researchDbPath(): string {
  return join(homedir(), '.raven', 'session', 'research.db')
}

export function researchRetentionCutoff(now = Date.now()): number {
  return now - RESEARCH_RETENTION_MS
}

export function lastSessionResearchError(home = ravenclawHome()): boolean {
  return ['ravenclaw.log', 'ravenclaw.log.1', 'ravenclaw.log.2'].some((file) => {
    try {
      const fd = openSync(join(home, 'logs', file), 'r')
      try {
        const size = fstatSync(fd).size
        const buffer = Buffer.alloc(Math.min(size, 64 * 1024))
        const offset = size - buffer.length
        const count = readSync(fd, buffer, 0, buffer.length, offset)
        const lines = buffer.toString('utf8', 0, count).split('\n')
        if (offset > 0) lines.shift()
        return lines.some((line) => line.startsWith(`{"type":"${COLLECTION_ERROR}"`))
      } finally {
        closeSync(fd)
      }
    } catch {
      return false
    }
  })
}

export function createSessionResearch(opts: {
  enabled: boolean
  projectCwd: () => string
  logError: (event: { type: string }) => void
  path?: string
}): ResearchTurnObserver & { prepare(): void; takeWarning(): string | undefined; close(): void } {
  const path = opts.path ?? researchDbPath()
  let store: ResearchStore | undefined
  let lastPruneAt: number | undefined
  let failed = false
  let warning: string | undefined
  const pendingEnds = new Map<string, Parameters<ResearchTurnObserver['finishTurn']>>()

  function record<T>(operation: () => T): T | undefined {
    try {
      return operation()
    } catch {
      if (!failed) {
        failed = true
        warning = WARNING
        opts.logError({ type: COLLECTION_ERROR })
      }
      return undefined
    }
  }

  function flushPendingEnds(current: ResearchStore): void {
    for (const [turnId, end] of pendingEnds) {
      if (!record(() => {
        current.finishTurn(...end)
        return true
      })) break
      pendingEnds.delete(turnId)
    }
  }

  return {
    prepare() {
      const now = Date.now()
      const pruneDue = lastPruneAt === undefined || now - lastPruneAt >= DAY_MS
      if (!opts.enabled && !pruneDue) return
      record(() => {
        const current = (store ??= openResearchStore(path, { create: opts.enabled }))
        if (current) flushPendingEnds(current)
        if (pruneDue) {
          record(() => current?.prune(researchRetentionCutoff(now)))
          lastPruneAt = now
        }
      })
    },
    startTurn(input) {
      if (!opts.enabled || !store) return undefined
      return record(() => {
        const projectId = createHash('sha256').update(resolve(opts.projectCwd())).digest('hex')
        return store?.startTurn({ ...input, projectId, version: VERSION })
      })
    },
    modelAttempt(handle, event) {
      record(() => store?.modelAttempt(handle, event))
    },
    toolResult(handle, event) {
      record(() => store?.toolResult(handle, event))
    },
    finishTurn(handle, reason, endedAt) {
      const current = store
      if (!current) return
      if (!record(() => {
        current.finishTurn(handle, reason, endedAt)
        return true
      })) pendingEnds.set(handle.turnId, [handle, reason, endedAt])
    },
    clearSession(sessionId) {
      if (!record(() => {
        const current = (store ??= openResearchStore(path, { create: false }))
        current?.clearSession(sessionId)
        return true
      })) throw new Error('Research record cleanup failed')
    },
    takeWarning() {
      const message = warning
      warning = undefined
      return message
    },
    close() {
      if (store) flushPendingEnds(store)
      record(() => store?.close())
      store = undefined
      pendingEnds.clear()
    },
  }
}
