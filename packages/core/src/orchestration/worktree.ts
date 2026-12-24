import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionJob } from '../types'
import {
  independentCommits,
  shadowBranchName,
  unreachableTips,
  WORKTREE_ADD,
  worktreeTips,
  type WorktreeTips,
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

export interface WorktreeCleanupReport {
  path: string
  dirty: boolean
  pruned: boolean
  /** Shadow branch left behind: the worktree was kept, or the branch has commits. */
  leftoverBranch?: string
  /** Committed work, one entry per line of history. */
  commits?: ChildCommits[]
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

export function prepareChildWorktree(
  parentCwd: string,
  childSessionId: string,
  isolation: IsolationMode,
  parentJob?: SessionJob,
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
    added = runGit(toplevel, [...WORKTREE_ADD, '-b', shadow, worktreePath, baseSha])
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
    added = runGit(toplevel, [...WORKTREE_ADD, '--detach', worktreePath, baseSha])
  }
  if (!added.ok) return fallback

  return {
    cwd: worktreePath,
    created: true,
    ...(job !== undefined ? { job } : {}),
    cleanup: () => cleanupChildWorktree({ toplevel, worktreePath, childSessionId, baseSha, shadow }),
  }
}

function cleanupChildWorktree(child: {
  toplevel: string
  worktreePath: string
  childSessionId: string
  baseSha: string
  shadow: string | undefined
}): WorktreeCleanupReport {
  const { toplevel, worktreePath, baseSha, shadow } = child
  const kept = (dirty: boolean, commits: ChildCommits[], note?: string): WorktreeCleanupReport => ({
    path: worktreePath,
    dirty,
    pruned: false,
    ...(shadow !== undefined ? { leftoverBranch: shadow } : {}),
    ...(commits.length > 0 ? { commits } : {}),
    ...(note !== undefined ? { note } : {}),
  })
  const uncheckable = 'could not check the worktree for commits; worktree kept'

  const dirty = isWorktreeDirty(worktreePath)
  const found = worktreeTips(worktreePath, shadow)
  if (!found) return dirty ? kept(true, []) : kept(false, [], uncheckable)
  if (dirty) return kept(true, describeCommits(worktreePath, found, [found.head], baseSha) ?? [])

  const { ownTip } = found
  const onlyOnShadow = ownTip === undefined ? [] : unreachableTips(worktreePath, [ownTip], baseSha, shadow)
  if (!onlyOnShadow) return kept(false, [], uncheckable)
  const keepShadow = ownTip !== undefined && ownTip !== baseSha && (onlyOnShadow.length > 0 || found.made.has(ownTip))
  const lost = unreachableTips(worktreePath, found.tips, baseSha, keepShadow ? undefined : shadow)
  if (!lost) return kept(false, [], uncheckable)

  let failure: string | undefined
  lost.forEach((sha, i) => {
    const branch = childBranchName(child.childSessionId, i)
    if (!runGit(toplevel, ['branch', '--no-track', branch, sha]).ok) {
      failure ??= `could not create branch ${branch} at ${sha}; worktree kept`
    }
  })
  const commits = describeCommits(worktreePath, found, lost, baseSha, keepShadow ? undefined : shadow)
  if (failure !== undefined) return kept(false, commits ?? [], failure)
  if (!commits) return kept(false, [], uncheckable)

  // No --force: when git refuses, something is there that it would not throw away.
  const removed = runGit(toplevel, ['worktree', 'remove', worktreePath])
  if (!removed.ok && existsSync(worktreePath)) {
    return kept(isWorktreeDirty(worktreePath), commits, 'git worktree remove failed; worktree kept')
  }
  if (shadow !== undefined && !keepShadow) runGit(toplevel, ['branch', '-D', shadow])
  return {
    path: worktreePath,
    dirty: false,
    pruned: true,
    ...(shadow !== undefined && keepShadow ? { leftoverBranch: shadow } : {}),
    ...(commits.length > 0 ? { commits } : {}),
  }
}

function childBranchName(childSessionId: string, index: number): string {
  const short = shadowBranchName(childSessionId).slice('raven/'.length)
  return `raven/child-${short}${index === 0 ? '' : `-${index + 1}`}`
}

/** Rows for `always` plus every tip the child committed itself. Never names `doomedBranch`. Undefined on a git error. */
function describeCommits(
  cwd: string,
  found: WorktreeTips,
  always: string[],
  baseSha: string,
  doomedBranch?: string,
): ChildCommits[] | undefined {
  const own = found.tips.filter((sha) => always.includes(sha) || found.made.has(sha))
  const tips = independentCommits(cwd, own)
  if (!tips) return undefined
  const current = runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim()
  const rows: ChildCommits[] = []
  for (const head of tips) {
    const counted = runGit(cwd, ['rev-list', '--count', head, '--not', baseSha, '--'])
    const refs = runGit(cwd, [
      'for-each-ref', `--contains=${head}`, '--format=%(objectname)%09%(refname:short)', 'refs/heads', 'refs/remotes', 'refs/tags',
    ])
    if (!counted.ok || !refs.ok) return undefined
    const count = Number(counted.stdout.trim())
    if (count === 0) continue
    const holders = refs.stdout.split('\n').filter((line) => line !== '').map((line) => line.split('\t'))
      .filter((row) => row[1] !== doomedBranch)
    const names = holders.map((row) => row[1])
    const branch = names.find((name) => name === current)
      ?? holders.find((row) => row[0] === head)?.[1]
      ?? names[0]
    // Branch names may hold shell characters; the SHA never does.
    const target = branch !== undefined && /^\w[\w./-]*$/.test(branch) ? branch : head
    rows.push({ ...(branch !== undefined ? { branch } : {}), count, head, merge: `git merge ${target}` })
  }
  return rows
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
    return { ok: result.status === 0, stdout: result.stdout ?? '' }
  } catch {
    return { ok: false, stdout: '' }
  }
}
