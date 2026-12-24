import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ravenclawHome } from '../home'
import { isInTreePath } from '../permissions/modes'
import { createWorkspaceFs } from '../tools/workspace-fs'
import type { TerminalBackend } from '../tools/terminal-backend'

export interface FileSnapshot {
  path: string
  existed: boolean
  backupPath?: string
  /** State after the agent's last write: content hash, or null when it deleted the file. */
  after?: string | null
  /** Something else changed the file between two of the agent's writes. */
  mixed?: boolean
}

export interface UndoResult {
  restored: string[]
  removed: string[]
  /** Left untouched: something other than the agent's file tools changed it. */
  skipped?: string[]
  /** Could not be restored; kept for another try. */
  failed?: string[]
  blocked?: boolean
}

export interface FileHistory {
  /** `messageIds`: the user messages whose removal drops this turn. */
  beginTurn(messageIds?: string[]): void
  endTurn(): void
  /** Name the turn that writes made outside a live turn belong to. */
  continueTurn?(messageIds: string[]): void
  snapshot(absPath: string): void
  /** Call after each write to a snapshotted path. null: deleted. Omitted: read what is on disk. */
  recordWrite?(absPath: string, content?: string | null): void
  undo(): Promise<UndoResult>
  /** Undo only the turns that one of these messages started. */
  undoTurn?(messageIds: string[]): Promise<UndoResult>
  /** Whether a turn started with this message since this history was created. */
  startedTurn?(messageId: string): boolean
  pendingCount(): number
  peekLast?(): { open: boolean } | undefined
  /** Snapshots recorded on the current (this-turn) generation. */
  turnWriteCount(): number
  /** Drop in-process generations. Does not undo files or delete backups. */
  reset(): void
}

interface Generation {
  open: boolean
  /** Holds writes made after its turn ended. */
  late?: boolean
  messageIds: string[]
  rows: FileSnapshot[]
}

export function createFileHistory(
  sessionId: string,
  home = ravenclawHome(),
  opts?: { backend?: TerminalBackend; cwd?: string },
): FileHistory {
  const root = join(home, 'file-history', sessionId)
  const generations: Generation[] = []
  let current: Generation | undefined
  let turnMessageIds: string[] = []
  const started = new Set<string>()
  let seq = 0
  const docker =
    opts?.backend?.kind === 'docker' && typeof opts.cwd === 'string' && opts.cwd.length > 0
      ? { backend: opts.backend, cwd: opts.cwd }
      : undefined

  function close(generation: Generation | undefined): void {
    if (!generation?.open) return
    generation.open = false
    // For callers that snapshot without recording their writes.
    for (const row of generation.rows) {
      if (row.after === undefined) setAfter(row, diskState(row.path))
    }
  }

  async function undoGeneration(generation: Generation): Promise<UndoResult> {
    const leftover: FileSnapshot[] = []
    const restored: string[] = []
    const removed: string[] = []
    const skipped: string[] = []
    const failed: string[] = []
    const fs = docker ? createWorkspaceFs({ cwd: docker.cwd, exec: docker.backend }) : undefined
    for (const row of [...generation.rows].reverse()) {
      const keepForRetry = () => {
        leftover.unshift(row)
        failed.push(row.path)
      }
      if (docker && !isInTreePath(docker.cwd, row.path)) {
        keepForRetry()
        continue
      }
      // The workspace is bind-mounted, so the host sees what a container sees.
      const now = diskState(row.path)
      const before = row.existed ? (row.backupPath ? diskState(row.backupPath) : null) : null
      const hasBefore = !row.existed || typeof before === 'string'
      if (hasBefore && now !== undefined && now === before) continue
      if (now === undefined || now !== row.after || row.mixed === true) {
        skipped.push(row.path)
        continue
      }
      if (!hasBefore) {
        keepForRetry()
        continue
      }
      try {
        if (!row.existed) {
          if (fs) await fs.unlink(row.path)
          else unlinkSync(row.path)
          removed.push(row.path)
        } else if (row.backupPath) {
          const content = readFileSync(row.backupPath)
          if (fs) {
            await fs.writeFile(row.path, content)
          } else {
            mkdirSync(dirname(row.path), { recursive: true })
            writeFileSync(row.path, content)
          }
          restored.push(row.path)
        }
      } catch {
        // A partial write is ours, so a retry may overwrite it.
        setAfter(row, diskState(row.path))
        keepForRetry()
      }
    }
    generation.rows = leftover
    const idx = generations.indexOf(generation)
    if (leftover.length === 0 && idx >= 0) {
      generations.splice(idx, 1)
      if (current === generation) current = generations[generations.length - 1]
    }
    return {
      restored,
      removed,
      ...(skipped.length > 0 ? { skipped } : {}),
      ...(failed.length > 0 ? { failed } : {}),
    }
  }

  return {
    beginTurn(messageIds = []) {
      close(current)
      turnMessageIds = [...messageIds]
      for (const id of messageIds) started.add(id)
      current = { open: true, messageIds: turnMessageIds, rows: [] }
      generations.push(current)
    },

    endTurn() {
      close(current)
    },

    continueTurn(messageIds) {
      turnMessageIds = [...messageIds]
    },

    snapshot(absPath) {
      if (!current || (!current.open && current.late !== true)) {
        current = { open: false, late: true, messageIds: turnMessageIds, rows: [] }
        generations.push(current)
      }
      const known = current.rows.find((row) => row.path === absPath)
      if (known) {
        if (known.after !== undefined && diskState(absPath) !== known.after) known.mixed = true
        return
      }
      mkdirSync(root, { recursive: true })
      if (!existsSync(absPath)) {
        current.rows.push({ path: absPath, existed: false })
        return
      }
      seq += 1
      const backupPath = join(root, `${String(seq).padStart(4, '0')}`)
      copyFileSync(absPath, backupPath)
      current.rows.push({ path: absPath, existed: true, backupPath })
    },

    recordWrite(absPath, content) {
      for (let i = generations.length - 1; i >= 0; i--) {
        const row = generations[i]?.rows.find((item) => item.path === absPath)
        if (!row) continue
        setAfter(row, content === undefined ? diskState(absPath) : content === null ? null : hash(content))
        return
      }
    },

    async undo() {
      const generation = generations.findLast((gen) => !gen.open && gen.rows.length > 0)
      if (generation) return undoGeneration(generation)
      const blocked = generations.some((gen) => gen.open && gen.rows.length > 0)
      return { restored: [], removed: [], ...(blocked ? { blocked: true } : {}) }
    },

    async undoTurn(messageIds) {
      const ids = new Set(messageIds)
      const targets = generations.filter((gen) => gen.messageIds.some((id) => ids.has(id)))
      if (targets.some((gen) => gen.open)) return { restored: [], removed: [], blocked: true }
      const total = { restored: new Set<string>(), removed: new Set<string>(), skipped: new Set<string>(), failed: new Set<string>() }
      for (const generation of targets.reverse()) {
        const one = await undoGeneration(generation)
        for (const path of one.restored) total.restored.add(path)
        for (const path of one.removed) total.removed.add(path)
        for (const path of one.skipped ?? []) total.skipped.add(path)
        for (const path of one.failed ?? []) total.failed.add(path)
      }
      return {
        restored: [...total.restored],
        removed: [...total.removed],
        ...(total.skipped.size > 0 ? { skipped: [...total.skipped] } : {}),
        ...(total.failed.size > 0 ? { failed: [...total.failed] } : {}),
      }
    },

    startedTurn(messageId) {
      return started.has(messageId)
    },

    pendingCount() {
      return generations.reduce((sum, gen) => sum + gen.rows.length, 0)
    },

    turnWriteCount() {
      return current ? current.rows.length : 0
    },

    peekLast() {
      const gen = generations[generations.length - 1]
      if (!gen) return undefined
      return { open: gen.open }
    },

    reset() {
      generations.length = 0
      current = undefined
      turnMessageIds = []
      started.clear()
    },
  }
}

export function formatUndoNotice(result: UndoResult): string {
  const counts: string[] = []
  if (result.restored.length > 0) counts.push(`restored ${result.restored.length}`)
  if (result.removed.length > 0) counts.push(`removed ${result.removed.length}`)
  const parts: string[] = []
  if (counts.length > 0) parts.push(counts.join(', '))
  if (result.skipped !== undefined) {
    parts.push(`left as is because something else changed them: ${result.skipped.join(', ')}`)
  }
  if (result.failed !== undefined) parts.push(`could not restore: ${result.failed.join(', ')}`)
  if (parts.length === 0) return result.blocked === true ? 'undo after the turn finishes' : 'nothing to undo'
  return `undo: ${parts.join('; ')}`
}

/** Snapshot, write, then record what the write left. `content` null means the write deletes the file. */
export async function trackWrite(
  history: FileHistory | undefined,
  path: string,
  content: string | null,
  write: () => Promise<void>,
): Promise<void> {
  history?.snapshot(path)
  try {
    await write()
  } catch (error) {
    history?.recordWrite?.(path)
    throw error
  }
  history?.recordWrite?.(path, content)
}

function hash(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

/** Content hash, null when missing, undefined when it is not a readable file. */
function diskState(path: string): string | null | undefined {
  try {
    return statSync(path).isFile() ? hash(readFileSync(path)) : undefined
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined
  }
}

function setAfter(row: FileSnapshot, state: string | null | undefined): void {
  if (state === undefined) delete row.after
  else row.after = state
}
