import { realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Message, ToolContext, Turn } from '../types'
import { assertInsideWorkspace } from './workspace-fs'

export function recordReadFile(turn: Turn, path: string, mtimeMs: number): void {
  turn.readFiles.add(path)
  if (!turn.readFileMtimes) turn.readFileMtimes = new Map()
  turn.readFileMtimes.set(path, mtimeMs)
}

export function stampReadMtime(
  { turn, externalFiles }: ToolContext,
  toolName: string,
  input: unknown,
  msg: Extract<Message, { role: 'tool' }>,
): void {
  if (toolName !== 'Read' || !msg.ok) return
  const path = (input as { path?: unknown } | undefined)?.path
  if (typeof path !== 'string' || path.length === 0) return
  const external = externalFiles?.find((file) => file.path === resolve(turn.cwd, path))
  if (external) {
    if (msg.blocks.some((block) => block.type === 'text' && block.text.startsWith('Read failed:'))) return
    const recorded = turn.readFileMtimes?.get(external.target)
    if (recorded !== undefined) {
      msg.readMtimeMs = recorded
      msg.externalReadPath = external.target
    }
    return
  }
  const recorded = lookupReadMtime(turn, resolve(turn.cwd, path), path)
  if (recorded !== undefined) msg.readMtimeMs = recorded
}

export function markReadPath(turn: Turn, path: string): void {
  let mtimeMs = 0
  try {
    const st = statSync(assertInsideWorkspace(turn.cwd, path))
    mtimeMs = st.mtimeMs
  } catch {
    mtimeMs = Date.now()
  }
  recordReadFile(turn, path, mtimeMs)
}

export function isApprovedExternalFile(ctx: ToolContext, path: string): boolean {
  return ctx.externalFiles?.some((file) => file.target === path) === true
}

export function markToolFileRead(ctx: ToolContext, path: string, mtimeMs?: number): void {
  if (!isApprovedExternalFile(ctx, path)) {
    markReadPath(ctx.turn, path)
    return
  }
  const recorded = mtimeMs ?? statSync(path, { throwIfNoEntry: false })?.mtimeMs
  if (recorded !== undefined) recordReadFile(ctx.turn, path, recorded)
}

export function wasToolFileRead(ctx: ToolContext, resolved: string, candidate: string): boolean {
  if (isApprovedExternalFile(ctx, resolved)) return ctx.turn.readFileMtimes?.has(resolved) === true
  return wasRead(ctx.turn.readFiles, resolved, candidate)
}

export function isToolFileStale(ctx: ToolContext, resolved: string, candidate: string): boolean {
  if (!isApprovedExternalFile(ctx, resolved)) return isStaleSinceRead(ctx.turn, resolved, candidate)
  return statSync(resolved, { throwIfNoEntry: false })?.mtimeMs !== ctx.turn.readFileMtimes?.get(resolved)
}

export function wasRead(readFiles: Set<string>, resolved: string, candidate: string): boolean {
  if (readFiles.has(resolved) || readFiles.has(candidate)) return true
  for (const seen of readFiles) {
    if (seen === resolved || seen === candidate) return true
    try {
      if (realpathSync(seen) === resolved) return true
    } catch {
      // entry may no longer exist
    }
  }
  return false
}

export function isStaleSinceRead(turn: Turn, resolved: string, candidate: string): boolean {
  const recorded = lookupReadMtime(turn, resolved, candidate)
  if (recorded === undefined) return false
  try {
    const st = statSync(assertInsideWorkspace(turn.cwd, resolved))
    return st.mtimeMs !== recorded
  } catch {
    return false
  }
}

function textOf(msg: Message): string {
  return msg.blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

export function forgetReadsNotInTail(turn: Turn, messages: Message[]): void {
  const pending = new Map<string, string>()
  const evidenced = new Set<string>()
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      for (const block of msg.blocks) {
        if (block.type !== 'tool_use' || block.name !== 'Read') continue
        const path = (block.input as { path?: unknown } | undefined)?.path
        if (typeof path === 'string' && path.length > 0) pending.set(block.id, path)
      }
    }
    if (msg.role === 'tool' && msg.ok) {
      const path = pending.get(msg.toolUseId)
      if (path === undefined) continue
      if (textOf(msg).startsWith('[cleared ')) continue
      evidenced.add(msg.externalReadPath ?? resolve(turn.cwd, path))
    }
  }

  const keep = (seen: string): boolean => evidenced.has(seen) || evidenced.has(resolve(turn.cwd, seen))
  for (const seen of [...turn.readFiles]) {
    if (!keep(seen)) turn.readFiles.delete(seen)
  }
  if (turn.readFileMtimes) {
    for (const seen of [...turn.readFileMtimes.keys()]) {
      if (!keep(seen)) turn.readFileMtimes.delete(seen)
    }
  }
}

function lookupReadMtime(turn: Turn, resolved: string, candidate: string): number | undefined {
  const map = turn.readFileMtimes
  if (!map) return undefined
  const direct = map.get(resolved) ?? map.get(candidate)
  if (direct !== undefined) return direct
  for (const [seen, mtime] of map) {
    if (seen === resolved || seen === candidate) return mtime
    try {
      if (realpathSync(seen) === resolved) return mtime
    } catch {
      // entry may no longer exist
    }
  }
  return undefined
}
