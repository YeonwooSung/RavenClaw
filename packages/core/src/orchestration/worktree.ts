import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionJob } from '../types'
import { gitOptionsFor } from '../git-guard'
import type { ProjectTrust } from '../trust'
import {
  commitAt,
  inspectWorktree,
  nestedWorktrees,
  saveCommits,
  savedRefsSummary,
  shadowBranchName,
  WORKTREE_ADD,
  type WorktreeWork,
} from '../tools/session-worktree'

export type IsolationMode = 'none' | 'worktree'

export interface ChildCommits {
  /** Branch that holds the commits. Absent when only the kept worktree does. */
  branch?: string
  /** Commits since the worktree was created. */
  count: number
  head: string
  /** Command that brings the commits into the caller's branch. */
  merge: string
}

/** Commits the child moved away from: saved, but not offered for merging. */
export interface LeftBehindCommits {
  /** Separate lines of history. */
  count: number
  /** Refs that hold them, or their common prefix. Empty when only the kept worktree does. */
  refs: string[]
  inspect: string
}

export interface WorktreeCleanupReport {
  path: string
  dirty: boolean
  pruned: boolean
  /** Shadow branch left behind: the worktree was kept, or only that branch holds its commits. */
  leftoverBranch?: string
  /** The child's committed work: its current tip. */
  commits?: ChildCommits[]
  leftBehind?: LeftBehindCommits
  /** Why a clean worktree was kept. */
  note?: string
}

export interface ChildWorktree {
  cwd: string
  created: boolean
  cleanup: () => WorktreeCleanupReport
  job?: SessionJob
}

const GIT_TIMEOUT_MS = 30_000
const MAX_BRANCH_SUFFIX = 100

export function prepareChildWorktree(
  parentCwd: string,
  childSessionId: string,
  isolation: IsolationMode,
  parentJob?: SessionJob,
  trust?: ProjectTrust,
): ChildWorktree {
  const fallback: ChildWorktree = {
    cwd: parentCwd,
    created: false,
    cleanup: () => ({ path: parentCwd, dirty: false, pruned: false }),
  }
  if (isolation !== 'worktree') return fallback

  const toplevel = gitToplevel(parentCwd)
  if (!toplevel) return fallback

  const worktreePath = join(parentCwd, '.ravenclaw', 'worktrees', childSessionId)
  try {
    mkdirSync(join(parentCwd, '.ravenclaw', 'worktrees'), { recursive: true })
  } catch {
    return fallback
  }

  let job: SessionJob | undefined
  let shadow: string | undefined
  let added: { ok: boolean; stdout: string }
  const base = runGit(parentJob ? parentJob.worktreePath : toplevel, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const baseSha = base.stdout.trim()
  if (!base.ok || baseSha === '') return fallback
  if (parentJob) {
    shadow = shadowBranchName(childSessionId)
    added = runGit(toplevel, [...gitOptionsFor(toplevel, trust), ...WORKTREE_ADD, '-b', shadow, worktreePath, baseSha])
    if (added.ok) {
      job = {
        baseBranch: parentJob.shadowBranch,
        shadowBranch: shadow,
        baseCommitSha: baseSha,
        worktreePath,
      }
    } else {
      shadow = undefined
    }
  } else {
    added = runGit(toplevel, [...gitOptionsFor(toplevel, trust), ...WORKTREE_ADD, '--detach', worktreePath, baseSha])
  }
  if (!added.ok) return fallback

  return {
    cwd: worktreePath,
    created: true,
    ...(job !== undefined ? { job } : {}),
    cleanup: () => cleanupChildWorktree({
      toplevel,
      callerCwd: parentJob ? parentJob.worktreePath : toplevel,
      worktreePath,
      childSessionId,
      baseSha,
      shadow,
    }),
  }
}

interface ChildCleanup {
  toplevel: string
  callerCwd: string
  worktreePath: string
  childSessionId: string
  baseSha: string
  shadow: string | undefined
}

function cleanupChildWorktree(child: ChildCleanup): WorktreeCleanupReport {
  const { toplevel, worktreePath, baseSha, shadow } = child
  const dirty = isWorktreeDirty(worktreePath)
  const work = inspectWorktree(worktreePath, { known: [baseSha], doomedBranch: shadow })
  const kept = (note?: string): WorktreeCleanupReport => {
    const left = work?.leftBehind.length ?? 0
    return {
      path: worktreePath,
      dirty,
      pruned: false,
      ...(shadow !== undefined ? { leftoverBranch: shadow } : {}),
      ...(work ? commitsField(child, work, holderOf(worktreePath, work.head)) : {}),
      ...(left > 0 ? { leftBehind: { count: left, refs: [], inspect: 'git reflog, run in the kept worktree' } } : {}),
      ...(note !== undefined ? { note } : {}),
    }
  }
  if (dirty) return kept()
  if (!work) return kept('could not check the worktree for commits; worktree kept')
  const nested = nestedWorktrees(toplevel, worktreePath)
  if (!nested) return kept('could not list the git worktrees inside this one; worktree kept')
  if (nested.length > 0) return kept(`contains other git worktrees: ${nested.join(', ')}; worktree kept`)

  const onShadow = !work.headHeld && shadow !== undefined && commitAt(toplevel, `refs/heads/${shadow}`) === work.head
  let branch: string | undefined
  if (work.headHeld) branch = holderOf(worktreePath, work.head, shadow)
  else if (onShadow) branch = shadow
  else {
    branch = createChildBranch(toplevel, child.childSessionId, work.head)
    if (branch === undefined) {
      return kept(`could not create branch ${childBranchName(child.childSessionId)} at ${work.head}; worktree kept`)
    }
  }
  const saved = saveCommits(toplevel, child.childSessionId, work.leftBehind)
  if (!saved) return kept('could not save commits the child left behind; worktree kept')

  const keepShadow = onShadow || work.branchTip !== undefined
  const refs = [...(work.branchTip !== undefined && shadow !== undefined ? [shadow] : []), ...saved]
  const extras = {
    ...(shadow !== undefined && keepShadow ? { leftoverBranch: shadow } : {}),
    ...commitsField(child, work, branch),
    ...(refs.length > 0 ? { leftBehind: { count: refs.length, ...savedRefsSummary(refs) } } : {}),
  }

  // No --force: when git refuses, something is there that it would not throw away.
  const removed = runGit(toplevel, ['worktree', 'remove', worktreePath])
  if (!removed.ok && existsSync(worktreePath)) {
    return {
      path: worktreePath,
      dirty: isWorktreeDirty(worktreePath),
      pruned: false,
      ...extras,
      ...(shadow !== undefined ? { leftoverBranch: shadow } : {}),
      note: 'git worktree remove failed; worktree kept',
    }
  }
  if (shadow !== undefined && !keepShadow) runGit(toplevel, ['branch', '-D', shadow])
  return { path: worktreePath, dirty: false, pruned: true, ...extras }
}

function childBranchName(childSessionId: string): string {
  return `raven/child-${shadowBranchName(childSessionId).slice('raven/'.length)}`
}

/** Creates the first free `raven/child-<id>`, `-2`, `-3`, … at `sha`. */
function createChildBranch(cwd: string, childSessionId: string, sha: string): string | undefined {
  for (let n = 1; n <= MAX_BRANCH_SUFFIX; n++) {
    const branch = `${childBranchName(childSessionId)}${n === 1 ? '' : `-${n}`}`
    if (runGit(cwd, ['branch', '--no-track', branch, sha]).ok) return branch
    if (commitAt(cwd, `refs/heads/${branch}`) === undefined) return undefined
  }
  return undefined
}

/** A branch, remote branch or tag that holds `sha`, preferring the one checked out, then one exactly there. */
function holderOf(cwd: string, sha: string, doomedBranch?: string): string | undefined {
  const current = runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim()
  if (current !== '' && current !== doomedBranch) return current
  const exclude = (stdout: string) => stdout.split('\n').find((name) => name !== '' && name !== doomedBranch)
  for (const match of ['--points-at', '--contains']) {
    for (const refs of ['refs/heads', 'refs/remotes', 'refs/tags']) {
      const found = exclude(runGit(cwd, ['for-each-ref', '--count=2', `${match}=${sha}`, '--format=%(refname:short)', refs]).stdout)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** The row for the current tip. Empty when it adds nothing to the base or the caller already has it. */
function commitsField(child: ChildCleanup, work: WorktreeWork, branch: string | undefined): { commits?: ChildCommits[] } {
  const { head, ahead: count } = work
  if (count === 0) return {}
  const callerHead = commitAt(child.callerCwd, 'HEAD')
  if (work.headHeld && callerHead !== undefined
    && runGit(child.toplevel, ['merge-base', '--is-ancestor', head, callerHead]).ok) return {}
  // Branch names may hold shell characters; the SHA never does.
  const target = branch !== undefined && /^\w[\w./-]*$/.test(branch) ? branch : head
  return { commits: [{ ...(branch !== undefined ? { branch } : {}), count, head, merge: `git merge ${target}` }] }
}

export function isWorktreeDirty(cwd: string): boolean {
  const result = runGit(cwd, ['status', '--porcelain'])
  if (!result.ok) return true
  return result.stdout.length > 0
}

function gitToplevel(cwd: string): string | undefined {
  const result = runGit(cwd, ['rev-parse', '--show-toplevel'])
  if (!result.ok) return undefined
  const line = result.stdout.trim()
  return line.length > 0 ? line : undefined
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    delete env.GIT_DIR
    delete env.GIT_WORK_TREE
    delete env.GIT_INDEX_FILE
    const result = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      env,
    })
    return { ok: result.status === 0, stdout: result.stdout ?? '' }
  } catch {
    return { ok: false, stdout: '' }
  }
}
