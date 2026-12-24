import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ravenclawHome } from '../home'
import type { SessionJob } from '../types'

export interface SessionWorktree {
  originalCwd: string
  worktreePath: string
  name: string
  baseBranch?: string
  shadowBranch?: string
  baseCommitSha?: string
}

export type WorktreeExitAction = 'keep' | 'remove'

const GIT_TIMEOUT_MS = 30_000
const NAMED_COMMITS = 5

/** `git worktree add` with a HEAD reflog even when the repo turns reflogs off; cleanup needs it. */
export const WORKTREE_ADD = ['-c', 'core.logAllRefUpdates=true', 'worktree', 'add']

const sessions = new Map<string, SessionWorktree>()

export function shadowBranchName(sessionId: string, name?: string): string {
  return `raven/${worktreeName(sessionId, name)}`
}

export function jobFromSessionWorktree(row: SessionWorktree): SessionJob | undefined {
  if (
    row.baseBranch === undefined ||
    row.shadowBranch === undefined ||
    row.baseCommitSha === undefined
  ) {
    return undefined
  }
  return {
    baseBranch: row.baseBranch,
    shadowBranch: row.shadowBranch,
    baseCommitSha: row.baseCommitSha,
    worktreePath: row.worktreePath,
  }
}

export function getSessionWorktree(sessionId: string): SessionWorktree | undefined {
  const live = sessions.get(sessionId)
  if (live) return live
  const loaded = loadSidecar(sessionId)
  if (loaded) sessions.set(sessionId, loaded)
  return loaded
}

export function enterSessionWorktree(
  sessionId: string,
  parentCwd: string,
  name?: string,
): { ok: boolean; cwd: string; job?: SessionJob; error?: string } {
  const existing = getSessionWorktree(sessionId)
  if (existing) {
    return {
      ok: false,
      cwd: existing.worktreePath,
      job: jobFromSessionWorktree(existing),
      error: 'session already has a worktree',
    }
  }

  const toplevel = gitToplevel(parentCwd)
  if (!toplevel) return { ok: false, cwd: parentCwd, error: 'not a git repository' }

  const slug = worktreeName(sessionId, name)
  const worktreePath = join(parentCwd, '.ravenclaw', 'worktrees', slug)
  try {
    mkdirSync(join(parentCwd, '.ravenclaw', 'worktrees'), { recursive: true })
  } catch (error) {
    return { ok: false, cwd: parentCwd, error: errorMessage(error) }
  }

  const baseSha = runGit(toplevel, ['rev-parse', 'HEAD']).stdout.trim()
  const baseBranch =
    runGit(toplevel, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim() || 'HEAD'
  const shadow = shadowBranchName(sessionId, name)
  const added = runGit(toplevel, [...WORKTREE_ADD, '-b', shadow, worktreePath, baseSha])
  if (!added.ok) {
    const detail = added.stderr.trim() || added.stdout.trim() || 'git worktree add failed'
    return { ok: false, cwd: parentCwd, error: detail }
  }

  const row: SessionWorktree = {
    originalCwd: parentCwd,
    worktreePath,
    name: slug,
    baseBranch,
    shadowBranch: shadow,
    baseCommitSha: baseSha,
  }
  sessions.set(sessionId, row)
  saveSidecar(sessionId, row)
  return { ok: true, cwd: worktreePath, job: jobFromSessionWorktree(row) }
}

export function exitSessionWorktree(
  sessionId: string,
  action: WorktreeExitAction,
  discard?: boolean,
): { ok: boolean; cwd: string; error?: string } {
  const existing = getSessionWorktree(sessionId)
  if (!existing) return { ok: false, cwd: '', error: 'no session worktree' }

  if (action === 'remove') {
    const dirty = isWorktreeDirty(existing.worktreePath)
    if (dirty && discard !== true) {
      return {
        ok: false,
        cwd: existing.worktreePath,
        error: 'worktree has uncommitted changes; pass discard to remove',
      }
    }
    if (discard !== true) {
      const refusal = unmergedCommitsRefusal(existing)
      if (refusal !== undefined) return { ok: false, cwd: existing.worktreePath, error: refusal }
    }
    const toplevel = gitToplevel(existing.originalCwd) ?? gitToplevel(existing.worktreePath)
    if (toplevel) {
      const args = dirty || discard === true
        ? ['worktree', 'remove', '--force', existing.worktreePath]
        : ['worktree', 'remove', existing.worktreePath]
      const removed = runGit(toplevel, args)
      if (!removed.ok) {
        const detail = removed.stderr.trim() || removed.stdout.trim() || 'git worktree remove failed'
        return { ok: false, cwd: existing.worktreePath, error: detail }
      }
      if (existing.shadowBranch) {
        runGit(toplevel, ['branch', '-D', existing.shadowBranch])
      }
    }
  }

  sessions.delete(sessionId)
  removeSidecar(sessionId)
  return { ok: true, cwd: existing.originalCwd }
}

function unmergedCommitsRefusal(row: SessionWorktree): string | undefined {
  const failed = 'could not check the worktree for unmerged commits; use action keep, or pass discard_changes to remove'
  const cwd = row.worktreePath
  const found = worktreeTips(cwd, row.shadowBranch)
  if (!found) return failed
  const lost = unreachableTips(cwd, found.tips, row.baseCommitSha, row.shadowBranch)
  if (!lost) return failed
  if (lost.length === 0) return undefined
  const range = [...lost, ...notReachable(row.baseCommitSha, row.shadowBranch)]
  const count = runGit(cwd, ['rev-list', '--count', ...range, '--'])
  const named = runGit(cwd, [
    'log', '-s', '--no-show-signature', '--no-color', `--max-count=${NAMED_COMMITS}`, '--format=%h %s', ...range, '--',
  ])
  if (!count.ok || !named.ok) return failed
  const total = Number(count.stdout.trim())
  const names = named.stdout.trim().split('\n')
  const more = total > names.length ? `; and ${total - names.length} more` : ''
  return (
    `worktree has ${total} commit${total === 1 ? '' : 's'} on no other branch: ${names.join('; ')}${more}. ` +
    `Merge first, save with git branch <name> ${lost.map((sha) => sha.slice(0, 12)).join(' / ')}, ` +
    'use action keep, or pass discard_changes to remove'
  )
}

export interface WorktreeTips {
  head: string
  /** Tip of the worktree's own branch, when that branch still exists. */
  ownTip?: string
  /** HEAD, the own branch tip, and every commit HEAD moved away from. */
  tips: string[]
  /** Commits HEAD reached by committing, merging or similar, not by checkout or reset. */
  made: Set<string>
}

// These moves keep the old commit as an ancestor, or replace it on purpose (amend, rebase).
const COMMITTING_MOVE = /^(commit|merge|cherry-pick|revert|am|pull|rebase)\b/

/**
 * Everything removing the worktree could orphan. Commits left on a detached HEAD
 * live only in the HEAD reflog, which git deletes with the worktree.
 * Undefined means the check failed and the worktree must be kept.
 */
export function worktreeTips(cwd: string, ownBranch?: string): WorktreeTips | undefined {
  const headResult = runGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const head = headResult.stdout.trim()
  if (!headResult.ok || head === '') return undefined
  for (const state of ['rebase-merge', 'rebase-apply']) {
    const path = runGit(cwd, ['rev-parse', '--git-path', state])
    if (!path.ok || existsSync(resolve(cwd, path.stdout.trim()))) return undefined
  }

  // Without its own reflog, `log -g HEAD` quietly reads the branch's instead.
  if (!runGit(cwd, ['reflog', 'exists', 'HEAD']).ok) return undefined
  const log = runGit(cwd, ['log', '-g', '-s', '--no-show-signature', '--no-color', '--format=%H%x09%gs', 'HEAD', '--'])
  const moves = log.stdout.split('\n').filter((line) => line !== '').map((line) => {
    const tab = line.indexOf('\t')
    return { sha: line.slice(0, tab), committing: COMMITTING_MOVE.test(line.slice(tab + 1)) }
  })
  if (!log.ok || moves.length === 0) return undefined

  const tips = new Set([head])
  const made = new Set<string>()
  // Newest first: the entry after a move holds the commit HEAD moved away from.
  moves.forEach((move, i) => {
    const previous = moves[i + 1]
    if (move.committing) made.add(move.sha)
    else if (previous && previous.sha !== move.sha) tips.add(previous.sha)
  })

  let ownTip: string | undefined
  if (ownBranch !== undefined) {
    const ref = `refs/heads/${ownBranch}`
    const refs = runGit(cwd, ['for-each-ref', '--format=%(refname)%09%(objectname)', ref])
    if (!refs.ok) return undefined
    ownTip = refs.stdout.split('\n').map((line) => line.split('\t')).find((row) => row[0] === ref)?.[1]
    if (ownTip !== undefined) tips.add(ownTip)
  }
  return { head, ...(ownTip !== undefined ? { ownTip } : {}), tips: [...tips], made }
}

/**
 * The tips, without those another tip contains, that no branch, remote branch or
 * tag holds once `doomedBranch` is gone. Undefined means the check failed.
 */
export function unreachableTips(
  cwd: string,
  tips: string[],
  baseSha: string | undefined,
  doomedBranch?: string,
): string[] | undefined {
  if (tips.length === 0) return []
  const result = runGit(cwd, ['rev-list', ...tips, ...notReachable(baseSha, doomedBranch), '--'])
  if (!result.ok) return undefined
  const lost = new Set(result.stdout.split('\n'))
  return independentCommits(cwd, tips.filter((sha) => lost.has(sha)))
}

export function independentCommits(cwd: string, shas: string[]): string[] | undefined {
  if (shas.length < 2) return shas
  const result = runGit(cwd, ['merge-base', '--independent', ...shas])
  if (!result.ok) return undefined
  const kept = new Set(result.stdout.split('\n'))
  return shas.filter((sha) => kept.has(sha))
}

function notReachable(baseSha: string | undefined, doomedBranch: string | undefined): string[] {
  return [
    '--not',
    ...(baseSha !== undefined ? [baseSha] : []),
    ...(doomedBranch !== undefined ? [`--exclude=${doomedBranch}`] : []),
    '--branches', '--remotes', '--tags',
  ]
}

function sidecarPath(sessionId: string): string {
  return join(ravenclawHome(), 'session-worktrees', `${sessionId}.json`)
}

function saveSidecar(sessionId: string, row: SessionWorktree): void {
  try {
    mkdirSync(join(ravenclawHome(), 'session-worktrees'), { recursive: true })
    writeFileSync(sidecarPath(sessionId), `${JSON.stringify(row)}\n`, 'utf8')
  } catch {
    // in-memory map still works for this process
  }
}

function loadSidecar(sessionId: string): SessionWorktree | undefined {
  try {
    const parsed = JSON.parse(readFileSync(sidecarPath(sessionId), 'utf8')) as Partial<SessionWorktree>
    if (
      typeof parsed.originalCwd === 'string' &&
      typeof parsed.worktreePath === 'string' &&
      typeof parsed.name === 'string'
    ) {
      const row: SessionWorktree = {
        originalCwd: parsed.originalCwd,
        worktreePath: parsed.worktreePath,
        name: parsed.name,
      }
      if (typeof parsed.baseBranch === 'string') row.baseBranch = parsed.baseBranch
      if (typeof parsed.shadowBranch === 'string') row.shadowBranch = parsed.shadowBranch
      if (typeof parsed.baseCommitSha === 'string') row.baseCommitSha = parsed.baseCommitSha
      return row
    }
  } catch {
    return undefined
  }
  return undefined
}

function removeSidecar(sessionId: string): void {
  try {
    unlinkSync(sidecarPath(sessionId))
  } catch {
    // already gone
  }
}

export function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    delete env.GIT_DIR
    delete env.GIT_WORK_TREE
    delete env.GIT_INDEX_FILE
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      env,
    })
    return { ok: result.status === 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  } catch {
    return { ok: false, stdout: '', stderr: '' }
  }
}

export function gitToplevel(cwd: string): string | undefined {
  const result = runGit(cwd, ['rev-parse', '--show-toplevel'])
  if (!result.ok) return undefined
  const line = result.stdout.trim()
  return line.length > 0 ? line : undefined
}

function isWorktreeDirty(cwd: string): boolean {
  const result = runGit(cwd, ['status', '--porcelain'])
  if (!result.ok) return true
  return result.stdout.trim().length > 0
}

function worktreeName(sessionId: string, name?: string): string {
  if (name !== undefined && name.length > 0) {
    const base = name.replace(/\\/g, '/').split('/').pop() ?? name
    const safe = base.replace(/[^A-Za-z0-9._-]/g, '_')
    if (safe.length > 0) return safe
  }
  const cleaned = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  return cleaned.slice(0, 8) || 'worktree'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
