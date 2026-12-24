import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionJob } from '../types'
import { gitRefusal, runGit } from '../git-guard'
import { assertNewProjectPath, makeProjectDir, ProjectPathError } from '../project-state'
import type { ProjectTrust } from '../trust'
import {
  commitAt,
  gitToplevel,
  inspectWorktree,
  isWorktreeDirty,
  nestedWorktrees,
  saveCommits,
  savedRefsSummary,
  shadowBranchName,
  WORKTREE_ADD,
  type WorktreeWork,
} from '../tools/session-worktree'

export { isWorktreeDirty }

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
  dirty: boolean | 'unknown'
  pruned: boolean
  /** Shadow branch left behind: the worktree was kept, or only that branch holds its commits. */
  leftoverBranch?: string
  /** The child's committed work: its current tip. */
  commits?: ChildCommits[]
  leftBehind?: LeftBehindCommits
  /** Why a worktree was kept that is clean or could not be checked. */
  note?: string
}

export interface ChildWorktree {
  cwd: string
  created: boolean
  /** Why no worktree was made although git could have made one. */
  refused?: string
  cleanup: () => WorktreeCleanupReport
  job?: SessionJob
}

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

  const refusal = gitRefusal(toplevel, trust)
  if (refusal !== undefined) return { ...fallback, refused: refusal }

  const worktreePath = join(parentCwd, '.ravenclaw', 'worktrees', childSessionId)
  try {
    makeProjectDir(parentCwd, join('.ravenclaw', 'worktrees'))
  } catch (error) {
    return error instanceof ProjectPathError ? { ...fallback, refused: error.message } : fallback
  }

  let job: SessionJob | undefined
  let shadow: string | undefined
  let added: { ok: boolean; stdout: string }
  const base = runGit(parentJob ? parentJob.worktreePath : toplevel, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const baseSha = base.stdout.trim()
  if (!base.ok || baseSha === '') return fallback
  try {
    assertNewProjectPath(parentCwd, join('.ravenclaw', 'worktrees', childSessionId))
  } catch (error) {
    return error instanceof ProjectPathError ? { ...fallback, refused: error.message } : fallback
  }
  if (parentJob) {
    shadow = shadowBranchName(childSessionId)
    added = runGit(toplevel, [...WORKTREE_ADD, '-b', shadow, worktreePath, baseSha], { trust })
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
    added = runGit(toplevel, [...WORKTREE_ADD, '--detach', worktreePath, baseSha], { trust })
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
      trust,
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
  trust: ProjectTrust | undefined
}

function cleanupChildWorktree(child: ChildCleanup): WorktreeCleanupReport {
  const { toplevel, worktreePath, baseSha, shadow, trust } = child
  const refusal = gitRefusal(worktreePath, trust)
  if (refusal !== undefined) {
    return {
      path: worktreePath,
      dirty: 'unknown',
      pruned: false,
      ...(shadow !== undefined ? { leftoverBranch: shadow } : {}),
      note: `could not check the worktree: ${refusal}; worktree kept`,
    }
  }
  const dirty = isWorktreeDirty(worktreePath, trust)
  const work = inspectWorktree(worktreePath, { known: [baseSha], doomedBranch: shadow }, trust)
  const kept = (note?: string): WorktreeCleanupReport => {
    const left = work?.leftBehind.length ?? 0
    return {
      path: worktreePath,
      dirty,
      pruned: false,
      ...(shadow !== undefined ? { leftoverBranch: shadow } : {}),
      ...(work ? commitsField(child, work, holderOf(worktreePath, work.head, undefined, trust)) : {}),
      ...(left > 0 ? { leftBehind: { count: left, refs: [], inspect: 'git reflog, run in the kept worktree' } } : {}),
      ...(note !== undefined ? { note } : {}),
    }
  }
  if (dirty) return kept()
  if (!work) return kept('could not check the worktree for commits; worktree kept')
  const nested = nestedWorktrees(toplevel, worktreePath, trust)
  if (!nested) return kept('could not list the git worktrees inside this one; worktree kept')
  if (nested.length > 0) return kept(`contains other git worktrees: ${nested.join(', ')}; worktree kept`)

  const onShadow = !work.headHeld && shadow !== undefined && commitAt(toplevel, `refs/heads/${shadow}`) === work.head
  let branch: string | undefined
  if (work.headHeld) branch = holderOf(worktreePath, work.head, shadow, trust)
  else if (onShadow) branch = shadow
  else {
    branch = createChildBranch(toplevel, child.childSessionId, work.head, trust)
    if (branch === undefined) {
      return kept(`could not create branch ${childBranchName(child.childSessionId)} at ${work.head}; worktree kept`)
    }
  }
  const saved = saveCommits(toplevel, child.childSessionId, work.leftBehind, trust)
  if (!saved) return kept('could not save commits the child left behind; worktree kept')

  const keepShadow = onShadow || work.branchTip !== undefined
  const refs = [...(work.branchTip !== undefined && shadow !== undefined ? [shadow] : []), ...saved]
  const extras = {
    ...(shadow !== undefined && keepShadow ? { leftoverBranch: shadow } : {}),
    ...commitsField(child, work, branch),
    ...(refs.length > 0 ? { leftBehind: { count: refs.length, ...savedRefsSummary(refs) } } : {}),
  }

  // No --force: when git refuses, something is there that it would not throw away.
  const removed = runGit(toplevel, ['worktree', 'remove', worktreePath], { trust })
  if (!removed.ok && existsSync(worktreePath)) {
    return {
      path: worktreePath,
      dirty: isWorktreeDirty(worktreePath, trust),
      pruned: false,
      ...extras,
      ...(shadow !== undefined ? { leftoverBranch: shadow } : {}),
      note: 'git worktree remove failed; worktree kept',
    }
  }
  if (shadow !== undefined && !keepShadow) runGit(toplevel, ['branch', '-D', shadow], { trust })
  return { path: worktreePath, dirty: false, pruned: true, ...extras }
}

function childBranchName(childSessionId: string): string {
  return `raven/child-${shadowBranchName(childSessionId).slice('raven/'.length)}`
}

/** Creates the first free `raven/child-<id>`, `-2`, `-3`, … at `sha`. */
function createChildBranch(cwd: string, childSessionId: string, sha: string, trust: ProjectTrust | undefined): string | undefined {
  for (let n = 1; n <= MAX_BRANCH_SUFFIX; n++) {
    const branch = `${childBranchName(childSessionId)}${n === 1 ? '' : `-${n}`}`
    if (runGit(cwd, ['branch', '--no-track', branch, sha], { trust }).ok) return branch
    if (commitAt(cwd, `refs/heads/${branch}`) === undefined) return undefined
  }
  return undefined
}

/** A branch, remote branch or tag that holds `sha`, preferring the one checked out, then one exactly there. */
function holderOf(
  cwd: string,
  sha: string,
  doomedBranch: string | undefined,
  trust: ProjectTrust | undefined,
): string | undefined {
  const current = runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim()
  if (current !== '' && current !== doomedBranch) return current
  const exclude = (stdout: string) => stdout.split('\n').find((name) => name !== '' && name !== doomedBranch)
  for (const match of ['--points-at', '--contains']) {
    for (const refs of ['refs/heads', 'refs/remotes', 'refs/tags']) {
      const found = exclude(runGit(cwd, ['for-each-ref', '--count=2', `${match}=${sha}`, '--format=%(refname:short)', refs], { trust }).stdout)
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
    && runGit(child.toplevel, ['merge-base', '--is-ancestor', head, callerHead], { trust: child.trust }).ok) return {}
  // Branch names may hold shell characters; the SHA never does.
  const target = branch !== undefined && /^\w[\w./-]*$/.test(branch) ? branch : head
  return { commits: [{ ...(branch !== undefined ? { branch } : {}), count, head, merge: `git merge ${target}` }] }
}
