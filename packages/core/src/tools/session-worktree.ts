import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { ravenclawHome } from '../home'
import type { SessionJob } from '../types'
import { gitRefusal, runGit } from '../git-guard'
import { assertNewProjectPath, makeProjectDir } from '../project-state'
import type { ProjectTrust } from '../trust'

export interface SessionWorktree {
  originalCwd: string
  worktreePath: string
  name: string
  baseBranch?: string
  shadowBranch?: string
  baseCommitSha?: string
}

export type WorktreeExitAction = 'keep' | 'remove'

/** Room for the SHA of every commit in a large history. */
export const HISTORY_MAX_BUFFER = 256 * 1024 * 1024
const NAMED_COMMITS = 5
const NAMED_REFS = 5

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
  trust?: ProjectTrust,
): { ok: boolean; cwd: string; job?: SessionJob; error?: string } {
  const existing = getSessionWorktree(sessionId)
  if (existing) {
    const job = jobFromSessionWorktree(existing)
    return {
      ok: false,
      cwd: existing.worktreePath,
      ...(job !== undefined ? { job } : {}),
      error: 'session already has a worktree',
    }
  }

  const toplevel = gitToplevel(parentCwd)
  if (!toplevel) return { ok: false, cwd: parentCwd, error: 'not a git repository' }

  const refusal = gitRefusal(toplevel, trust)
  if (refusal !== undefined) return { ok: false, cwd: parentCwd, error: refusal }

  const slug = worktreeName(sessionId, name)
  const worktreePath = join(parentCwd, '.ravenclaw', 'worktrees', slug)
  try {
    makeProjectDir(parentCwd, join('.ravenclaw', 'worktrees'))
  } catch (error) {
    return { ok: false, cwd: parentCwd, error: errorMessage(error) }
  }

  const baseSha = runGit(toplevel, ['rev-parse', 'HEAD']).stdout.trim()
  const baseBranch =
    runGit(toplevel, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim() || 'HEAD'
  const shadow = shadowBranchName(sessionId, name)
  try {
    assertNewProjectPath(parentCwd, join('.ravenclaw', 'worktrees', slug))
  } catch (error) {
    return { ok: false, cwd: parentCwd, error: errorMessage(error) }
  }
  const added = runGit(toplevel, [...WORKTREE_ADD, '-b', shadow, worktreePath, baseSha], { trust })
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
  const job = jobFromSessionWorktree(row)
  return { ok: true, cwd: worktreePath, ...(job !== undefined ? { job } : {}) }
}

export function exitSessionWorktree(
  sessionId: string,
  action: WorktreeExitAction,
  discard?: boolean,
  trust?: ProjectTrust,
): { ok: boolean; cwd: string; error?: string; saved?: string[] } {
  const existing = getSessionWorktree(sessionId)
  if (!existing) return { ok: false, cwd: '', error: 'no session worktree' }

  let saved: string[] = []
  if (action === 'remove') {
    const refuse = (error: string) => ({ ok: false, cwd: existing.worktreePath, error })
    const refusal = gitRefusal(existing.worktreePath, trust)
    if (refusal !== undefined) return refuse(`could not check the worktree: ${refusal}, or use action keep`)
    const dirty = isWorktreeDirty(existing.worktreePath, trust)
    if (dirty && discard !== true) {
      return refuse('worktree has uncommitted changes; pass discard to remove')
    }
    const toplevel = gitToplevel(existing.originalCwd) ?? gitToplevel(existing.worktreePath)
    if (toplevel) {
      const nested = nestedWorktrees(toplevel, existing.worktreePath, trust)
      if (!nested) return refuse('could not list the git worktrees inside this one; use action keep')
      const blocking = discard === true ? nested.filter((path) => nestedHasWork(path, existing, trust)) : nested
      if (blocking.length > 0) {
        const what = discard === true ? 'with work of their own, which discard does not cover' : 'that would be deleted too'
        return refuse(`worktree contains other git worktrees ${what}: ${blocking.join(', ')}. Remove those first, or use action keep`)
      }
    }
    if (discard !== true) {
      const work = inspectWorktree(existing.worktreePath, {
        known: existing.baseCommitSha === undefined ? [] : [existing.baseCommitSha],
        doomedBranch: existing.shadowBranch,
      }, trust)
      if (!work) return refuse(UNCHECKED_COMMITS)
      const unmerged = [...(work.headHeld ? [] : [work.head]), ...(work.branchTip !== undefined ? [work.branchTip] : [])]
      if (unmerged.length > 0) return refuse(unmergedCommitsRefusal(existing, unmerged, trust))
      const refs = saveCommits(existing.worktreePath, sessionId, work.leftBehind, trust)
      if (!refs) return refuse('could not save commits left behind in the worktree; use action keep, or pass discard_changes to remove')
      saved = refs
    }
    if (toplevel) {
      const args = dirty || discard === true
        ? ['worktree', 'remove', '--force', existing.worktreePath]
        : ['worktree', 'remove', existing.worktreePath]
      const removed = runGit(toplevel, args, { trust })
      if (!removed.ok) {
        const detail = removed.stderr.trim() || removed.stdout.trim() || 'git worktree remove failed'
        return refuse(saved.length > 0 ? `${detail}; commits left behind are saved as ${savedRefsSummary(saved).refs.join(', ')}` : detail)
      }
      if (existing.shadowBranch) {
        runGit(toplevel, ['branch', '-D', existing.shadowBranch], { trust })
      }
    }
  }

  sessions.delete(sessionId)
  removeSidecar(sessionId)
  return { ok: true, cwd: existing.originalCwd, ...(saved.length > 0 ? { saved } : {}) }
}

const UNCHECKED_COMMITS =
  'could not check the worktree for unmerged commits; use action keep, or pass discard_changes to remove'

function unmergedCommitsRefusal(row: SessionWorktree, tips: string[], trust: ProjectTrust | undefined): string {
  const known = row.baseCommitSha === undefined ? [] : [row.baseCommitSha]
  const log = runGit(row.worktreePath, [
    'log', '-s', '--no-show-signature', '--no-color', '--format=%h %s',
    ...tips, ...notHeld(known, row.shadowBranch), '--',
  ], { trust, maxBuffer: HISTORY_MAX_BUFFER })
  if (!log.ok) return UNCHECKED_COMMITS
  const names = log.stdout.trim().split('\n')
  const more = names.length > NAMED_COMMITS ? `; and ${names.length - NAMED_COMMITS} more` : ''
  const saves = tips.map((sha, i) => `git branch <name${tips.length > 1 ? `-${i + 1}` : ''}> ${sha.slice(0, 12)}`)
  return (
    `worktree has ${names.length} commit${names.length === 1 ? '' : 's'} on no other branch: ` +
    `${names.slice(0, NAMED_COMMITS).join('; ')}${more}. ` +
    `Merge first, save with ${saves.map((command) => `\`${command}\``).join(' and ')}, use action keep, or pass discard_changes to remove`
  )
}

export interface WorktreeWork {
  /** The current tip: this is the work. */
  head: string
  /** Commits in `head` beyond the known ones. */
  ahead: number
  /** Whether something that survives the removal already holds `head`. */
  headHeld: boolean
  /** Tip of `doomedBranch` when only that branch holds it and HEAD does not contain it: also work. */
  branchTip?: string
  /** Tips of all other commits HEAD once pointed at that nothing surviving holds. */
  leftBehind: string[]
}

/**
 * What removing the worktree would orphan. Commits HEAD moved away from may live
 * only in its reflog, which git deletes with the worktree.
 * `doomedBranch` does not count as holding anything.
 * Undefined means the check failed and the worktree must be kept.
 */
export function inspectWorktree(
  cwd: string,
  opts: { known: string[]; doomedBranch: string | undefined },
  trust?: ProjectTrust,
): WorktreeWork | undefined {
  const head = commitAt(cwd, 'HEAD')
  if (head === undefined) return undefined
  for (const state of ['rebase-merge', 'rebase-apply']) {
    const path = runGit(cwd, ['rev-parse', '--git-path', state])
    if (!path.ok || existsSync(resolve(cwd, path.stdout.trim()))) return undefined
  }

  const visited = headReflog(cwd, trust)
  if (!visited || visited.length === 0) return undefined

  let doomedTip: string | undefined
  if (opts.doomedBranch !== undefined) {
    const ref = `refs/heads/${opts.doomedBranch}`
    const refs = runGit(cwd, ['for-each-ref', '--format=%(objectname) %(refname)', ref], { trust })
    if (!refs.ok) return undefined
    doomedTip = lines(refs.stdout).find((line) => line.endsWith(` ${ref}`))?.split(' ')[0]
  }

  const ahead = runGit(cwd, ['rev-list', '--count', head, '--not', ...opts.known, '--'], { trust })
  if (!ahead.ok) return undefined
  const seen = [...new Set([head, ...visited, ...(doomedTip !== undefined ? [doomedTip] : [])])]
  // --ignore-missing: the reflog may name objects that no longer exist.
  const orphaned = revList(cwd, ['--ignore-missing', ...seen, ...notHeld(opts.known, opts.doomedBranch)], trust)
  if (!orphaned) return undefined
  const others = seen.filter((sha) => orphaned.has(sha) && sha !== head)
  const beyondHead = others.length === 0 ? new Set<string>() : revList(cwd, [...others, '--not', head], trust)
  if (!beyondHead) return undefined
  const tips = independentCommits(cwd, others.filter((sha) => beyondHead.has(sha)), trust)
  if (!tips) return undefined
  const branchTip = doomedTip !== undefined && orphaned.has(doomedTip) && beyondHead.has(doomedTip) ? doomedTip : undefined
  return {
    head,
    ahead: Number(ahead.stdout.trim()),
    headHeld: !orphaned.has(head),
    ...(branchTip !== undefined ? { branchTip } : {}),
    leftBehind: tips.filter((sha) => sha !== branchTip),
  }
}

/**
 * Every commit the worktree's own HEAD moved to or from. The "from" side matters
 * when the checked-out branch was moved from another worktree.
 */
function headReflog(cwd: string, trust: ProjectTrust | undefined): string[] | undefined {
  if (!runGit(cwd, ['reflog', 'exists', 'HEAD'], { trust }).ok) return undefined
  const path = runGit(cwd, ['rev-parse', '--git-path', 'logs/HEAD'])
  if (!path.ok) return undefined
  const file = resolve(cwd, path.stdout.trim())
  if (!existsSync(file)) {
    // Reftable repositories have no reflog file; git prints only the "to" side.
    const log = runGit(cwd, ['log', '-g', '-s', '--no-show-signature', '--no-color', '--format=%H', 'HEAD', '--'], { trust })
    return log.ok ? lines(log.stdout) : undefined
  }
  const shas: string[] = []
  try {
    for (const line of lines(readFileSync(file, 'utf8'))) {
      const match = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) /.exec(line)
      if (!match) return undefined
      shas.push(...match.slice(1).filter((sha) => !/^0+$/.test(sha)))
    }
  } catch {
    return undefined
  }
  return shas
}

/** Saves each commit under refs/raven/saved/<session id>/<n>. Undefined when one could not be written. */
export function saveCommits(cwd: string, sessionId: string, shas: string[], trust?: ProjectTrust): string[] | undefined {
  if (shas.length === 0) return []
  const prefix = savedRefPrefix(sessionId)
  const taken = runGit(cwd, ['for-each-ref', '--format=%(refname)', prefix], { trust })
  if (!taken.ok) return undefined
  let n = Math.max(0, ...lines(taken.stdout).map((ref) => Number(ref.slice(prefix.length)) || 0))
  const refs: string[] = []
  for (const sha of shas) {
    n += 1
    const ref = `${prefix}${n}`
    // The empty old value makes git refuse to overwrite an existing ref.
    if (!runGit(cwd, ['update-ref', ref, sha, ''], { trust }).ok) return undefined
    refs.push(ref)
  }
  return refs
}

function savedRefPrefix(sessionId: string): string {
  return `refs/raven/saved/${refSafeId(sessionId)}/`
}

export function refSafeId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || 'session'
}

/** The refs to show and the command to look at them; a long list becomes its common prefix. */
export function savedRefsSummary(refs: string[]): { refs: string[]; inspect: string } {
  if (refs.length <= NAMED_REFS) return { refs, inspect: `git log ${refs.join(' ')}` }
  const last = refs[refs.length - 1] ?? ''
  const prefix = last.slice(0, last.lastIndexOf('/') + 1)
  return { refs: [`${prefix}*`], inspect: `git for-each-ref ${prefix}` }
}

/** Existing worktrees registered below `path`. Undefined when git cannot list them. */
export function nestedWorktrees(toplevel: string, path: string, trust?: ProjectTrust): string[] | undefined {
  const list = runGit(toplevel, ['worktree', 'list', '--porcelain'], { trust })
  if (!list.ok) return undefined
  const outer = realPath(path)
  if (outer === undefined) return []
  return lines(list.stdout)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
    .filter((candidate) => realPath(candidate)?.startsWith(outer + sep) === true)
}

/** Uncommitted changes, or commits neither a surviving ref nor the session itself holds. */
function nestedHasWork(path: string, outer: SessionWorktree, trust: ProjectTrust | undefined): boolean {
  if (isWorktreeDirty(path, trust)) return true
  const own = [
    outer.baseCommitSha,
    commitAt(outer.worktreePath, 'HEAD'),
    outer.shadowBranch === undefined ? undefined : commitAt(path, `refs/heads/${outer.shadowBranch}`),
  ]
  const work = inspectWorktree(path, {
    known: own.filter((sha): sha is string => sha !== undefined),
    doomedBranch: outer.shadowBranch,
  }, trust)
  return !work || !work.headHeld || work.leftBehind.length > 0
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    return undefined
  }
}

export function commitAt(cwd: string, rev: string): string | undefined {
  const result = runGit(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])
  const sha = result.stdout.trim()
  return result.ok && sha !== '' ? sha : undefined
}

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '')
}

function revList(cwd: string, args: string[], trust: ProjectTrust | undefined): Set<string> | undefined {
  const result = runGit(cwd, ['rev-list', ...args, '--'], { trust, maxBuffer: HISTORY_MAX_BUFFER })
  return result.ok ? new Set(lines(result.stdout)) : undefined
}

/** Drops every commit that another one in the list contains. */
function independentCommits(cwd: string, shas: string[], trust: ProjectTrust | undefined): string[] | undefined {
  if (shas.length < 2) return shas
  const result = runGit(cwd, ['merge-base', '--independent', ...shas], { trust })
  if (!result.ok) return undefined
  const kept = new Set(lines(result.stdout))
  return shas.filter((sha) => kept.has(sha))
}

function notHeld(known: string[], doomedBranch: string | undefined): string[] {
  return [
    '--not', ...known,
    ...(doomedBranch !== undefined ? [`--exclude=${doomedBranch}`] : []),
    '--branches', '--remotes', '--tags', '--glob=refs/raven/saved',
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

export function gitToplevel(cwd: string): string | undefined {
  const result = runGit(cwd, ['rev-parse', '--show-toplevel'])
  if (!result.ok) return undefined
  const line = result.stdout.trim()
  return line.length > 0 ? line : undefined
}

/** Counts as dirty when git could not tell. */
export function isWorktreeDirty(cwd: string, trust?: ProjectTrust): boolean {
  const result = runGit(cwd, ['status', '--porcelain'], { trust })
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
