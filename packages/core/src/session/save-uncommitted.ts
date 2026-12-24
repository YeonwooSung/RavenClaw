import { type Stats, copyFileSync, existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { HISTORY_MAX_BUFFER, commitAt, gitToplevel, refSafeId, runGit } from '../tools/session-worktree'

// No hooks, no fsmonitor program, no refusal over line endings, no need for a configured identity.
const QUIET = [
  '--literal-pathspecs',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.safecrlf=false',
  '-c', 'user.name=RavenClaw',
  '-c', 'user.email=ravenclaw@localhost',
]

/**
 * Saves what `git reset --hard <target>` would destroy as a commit under
 * refs/raven/rewind/<session id>/<timestamp>. Works on a copy of the index, so the
 * worktree and the user's index stay as they are. The commit is shaped like a
 * stash: its tree is the worktree, and staged content that differs from the
 * worktree is its second parent.
 * `ref` is absent when there was nothing to save.
 */
export function saveUncommitted(
  worktree: string,
  sessionId: string,
  target: string,
): { ok: true; ref?: string } | { ok: false; error: string } {
  // A worktree that lost its .git file would otherwise make git act on the repository around it.
  const top = gitToplevel(worktree)
  if (top === undefined || !samePath(top, worktree)) return { ok: false, error: 'not a git worktree' }

  let dir: string | undefined
  try {
    dir = mkdtempSync(join(tmpdir(), 'ravenclaw-index-'))
    const index = join(dir, 'index')
    const git = (...args: string[]) => {
      const result = runGit(worktree, [...QUIET, ...args], HISTORY_MAX_BUFFER, index)
      if (!result.ok) {
        throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed`)
      }
      return result.stdout
    }
    copyIndex(worktree, index)

    const head = commitAt(worktree, 'HEAD')
    const headTree = head === undefined ? undefined : git('rev-parse', `${head}^{tree}`).trim()
    // Fails while a merge has conflicts; then the worktree holds the only merged content.
    const staged = runGit(worktree, [...QUIET, 'write-tree'], undefined, index)
    const stagedTree = staged.ok ? staged.stdout.trim() : undefined

    showHiddenChanges(worktree, git)
    git('add', '-A')
    addOverwritten(worktree, target, git)
    const tree = git('write-tree').trim()

    const clean = (value: string | undefined) =>
      value === headTree || (headTree === undefined && value !== undefined && git('ls-tree', value) === '')
    const stagedOnly = stagedTree !== undefined && stagedTree !== tree && !clean(stagedTree)
    if (clean(tree) && !stagedOnly) return { ok: true }

    const parents = head === undefined ? [] : ['-p', head]
    const message = `ravenclaw: uncommitted changes before rewind to ${target.slice(0, 12)}`
    if (stagedOnly) {
      const indexCommit = git('commit-tree', stagedTree, ...parents, '-m', `${message} (index)`).trim()
      parents.push('-p', indexCommit)
    }
    const commit = git('commit-tree', tree, ...parents, '-m', message).trim()

    const stamp = new Date().toISOString().replace(/[-:.]/g, '')
    const base = `refs/raven/rewind/${refSafeId(sessionId)}/${stamp}`
    let ref = base
    for (let n = 2; runGit(worktree, ['show-ref', '--verify', '--quiet', ref]).ok; n++) ref = `${base}-${n}`
    // The empty old value makes git refuse to overwrite an existing ref.
    git('update-ref', ref, commit, '')
    return { ok: true, ref }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
}

function copyIndex(worktree: string, to: string): void {
  const path = runGit(worktree, ['rev-parse', '--git-path', 'index'])
  if (!path.ok) throw new Error('could not find the git index')
  const from = resolve(worktree, path.stdout.trim())
  if (!existsSync(from)) return
  copyFileSync(from, to)
  // Git compares file times with the index time to spot edits made right after it was
  // written. A newer copy would hide those; an older one only costs a re-read.
  const seconds = Math.floor(statSync(from).mtimeMs / 1000)
  utimesSync(to, seconds, seconds)
}

/** `git add` ignores edits to assume-unchanged and skip-worktree files; a reset may not. */
function showHiddenChanges(worktree: string, git: (...args: string[]) => string): void {
  const assumed: string[] = []
  const skipped: string[] = []
  for (const entry of git('ls-files', '-v', '-z').split('\0')) {
    const tag = entry.slice(0, 1)
    const path = entry.slice(2)
    if (path === '') continue
    if (tag !== tag.toUpperCase()) assumed.push(path)
    // A missing skip-worktree file is outside the sparse checkout, not deleted.
    if (tag.toUpperCase() === 'S' && statAt(join(worktree, path))) skipped.push(path)
  }
  if (assumed.length > 0) git('update-index', '--no-assume-unchanged', '--', ...assumed)
  if (skipped.length > 0) git('update-index', '--no-skip-worktree', '--', ...skipped)
}

/** Adds ignored files that stand where the target commit has a file. */
function addOverwritten(worktree: string, target: string, git: (...args: string[]) => string): void {
  const sha = commitAt(worktree, target)
  // The reset itself will fail and report it.
  if (sha === undefined) return
  const tree = git('write-tree').trim()
  const blocking = new Set<string>()
  for (const path of git('diff-tree', '-r', '-z', '--name-only', '--no-renames', '--diff-filter=A', tree, sha).split('\0')) {
    // The file itself, or an ancestor that is not a directory.
    for (let at = path; at !== '' && at !== '.'; at = dirname(at)) {
      const stat = statAt(join(worktree, at))
      if (!stat) continue
      if (at === path || !stat.isDirectory()) blocking.add(at)
      break
    }
  }
  if (blocking.size > 0) git('add', '-f', '--', ...blocking)
}

function statAt(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}
