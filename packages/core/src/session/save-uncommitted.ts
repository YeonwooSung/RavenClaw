import { type Stats, copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { gitRefusal, runGit } from '../git-guard'
import { HISTORY_MAX_BUFFER, commitAt, gitToplevel, refSafeId } from '../tools/session-worktree'
import type { ProjectTrust } from '../trust'

// No hooks, no fsmonitor program, no refusal over line endings, no need for a configured identity.
const QUIET = [
  '--literal-pathspecs',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.safecrlf=false',
  '-c', 'user.name=RavenClaw',
  '-c', 'user.email=ravenclaw@localhost',
]

type Git = (args: string[], input?: string) => string

/**
 * Saves what `git reset --hard <target>` would destroy under
 * refs/raven/rewind/<session id>/<timestamp>. Works on a copy of the index, so the
 * worktree and the user's index stay as they are. Uncommitted changes become a
 * commit shaped like a stash: its tree is the worktree, its parent is HEAD, and
 * staged content that differs from the worktree is its second parent. Without any,
 * the ref names HEAD itself when the target does not contain it.
 * `ref` is absent when there was nothing to save; `saved` says what it holds.
 */
export function saveUncommitted(
  worktree: string,
  sessionId: string,
  target: string,
  trust?: ProjectTrust,
): { ok: true; ref?: string; saved?: string } | { ok: false; error: string } {
  // A worktree that lost its .git file would otherwise make git act on the repository around it.
  const top = gitToplevel(worktree)
  if (top === undefined || !samePath(top, worktree)) return { ok: false, error: 'not a git worktree' }

  const refusal = gitRefusal(worktree, trust)
  if (refusal !== undefined) return { ok: false, error: refusal }

  let dir: string | undefined
  try {
    dir = mkdtempSync(join(tmpdir(), 'ravenclaw-index-'))
    const index = join(dir, 'index')
    const git: Git = (args, input) => {
      const result = runGit(worktree, [...QUIET, ...args], {
        trust, maxBuffer: HISTORY_MAX_BUFFER, indexFile: index, ...(input !== undefined ? { input } : {}),
      })
      if (!result.ok) {
        throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed`)
      }
      return result.stdout
    }
    copyIndex(worktree, index)

    const head = commitAt(worktree, 'HEAD')
    const headTree = head === undefined ? undefined : git(['rev-parse', `${head}^{tree}`]).trim()
    // Fails while a merge has conflicts; then the worktree holds the only merged content.
    const staged = runGit(worktree, [...QUIET, 'write-tree'], { trust, indexFile: index })
    const stagedTree = staged.ok ? staged.stdout.trim() : undefined

    showHiddenChanges(worktree, git)
    git(['add', '-A'])
    const sha = commitAt(worktree, target)
    // Without a target the reset itself fails and reports it.
    if (sha !== undefined) addOverwritten(worktree, sha, git)
    const tree = git(['write-tree']).trim()

    const clean = (value: string | undefined) =>
      value === headTree || (headTree === undefined && value !== undefined && git(['ls-tree', value]) === '')
    const stagedOnly = stagedTree !== undefined && stagedTree !== tree && !clean(stagedTree)
    const dirty = !clean(tree) || stagedOnly
    const dropped = head !== undefined && sha !== undefined && !contains(worktree, sha, head, trust)
    if (!dirty && !dropped) return { ok: true }

    const saved = [...(dirty ? ['uncommitted changes'] : []), ...(dropped ? ['commits'] : [])].join(' and ')
    const prefix = `refs/raven/rewind/${refSafeId(sessionId)}`
    const previous = findSaved(prefix, git, dirty ? { tree, head, stagedTree: stagedOnly ? stagedTree : undefined } : head)
    if (previous !== undefined) return { ok: true, ref: previous, saved }

    const parents = head === undefined ? [] : ['-p', head]
    const message = `ravenclaw: uncommitted changes before rewind to ${target.slice(0, 12)}`
    if (stagedOnly) {
      const indexCommit = git(['commit-tree', stagedTree, ...parents, '-m', `${message} (index)`]).trim()
      parents.push('-p', indexCommit)
    }
    const commit = !dirty && head !== undefined ? head : git(['commit-tree', tree, ...parents, '-m', message]).trim()

    const stamp = new Date().toISOString().replace(/[-:.]/g, '')
    const base = `${prefix}/${stamp}`
    let ref = base
    for (let n = 2; runGit(worktree, ['show-ref', '--verify', '--quiet', ref], { trust }).ok; n++) ref = `${base}-${n}`
    // The empty old value makes git refuse to overwrite an existing ref.
    git(['update-ref', ref, commit, ''])
    return { ok: true, ref, saved }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
}

function contains(worktree: string, commit: string, ancestor: string, trust: ProjectTrust | undefined): boolean {
  return runGit(worktree, ['merge-base', '--is-ancestor', ancestor, commit], { trust }).ok
}

/** The ref an earlier attempt left for the same content, so that retries do not pile up refs. */
function findSaved(
  prefix: string,
  git: Git,
  wanted: string | undefined | { tree: string; head: string | undefined; stagedTree: string | undefined },
): string | undefined {
  const format = '%(refname) %(objectname) %(tree) %(parent)'
  for (const line of git(['for-each-ref', `--format=${format}`, prefix]).split('\n')) {
    const [ref, commit, tree, ...parents] = line.trim().split(' ')
    if (!ref) continue
    if (typeof wanted !== 'object') {
      if (commit === wanted) return ref
      continue
    }
    if (tree !== wanted.tree) continue
    const staged = wanted.head === undefined ? parents : parents.slice(1)
    if (wanted.head !== undefined && parents[0] !== wanted.head) continue
    if (staged.length !== (wanted.stagedTree === undefined ? 0 : 1)) continue
    if (staged[0] !== undefined && git(['rev-parse', `${staged[0]}^{tree}`]).trim() !== wanted.stagedTree) continue
    return ref
  }
  return undefined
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
function showHiddenChanges(worktree: string, git: Git): void {
  const assumed: string[] = []
  const skipped: string[] = []
  for (const entry of git(['ls-files', '-v', '-z']).split('\0')) {
    const tag = entry.slice(0, 1)
    const path = entry.slice(2)
    if (path === '') continue
    if (tag !== tag.toUpperCase()) assumed.push(path)
    // A missing skip-worktree file is outside the sparse checkout, not deleted.
    if (tag.toUpperCase() === 'S' && statAt(join(worktree, path))) skipped.push(path)
  }
  if (assumed.length > 0) git(['update-index', '--no-assume-unchanged', '-z', '--stdin'], assumed.join('\0'))
  if (skipped.length > 0) git(['update-index', '--no-skip-worktree', '-z', '--stdin'], skipped.join('\0'))
}

/** Adds ignored files that stand where the target commit has a file. */
function addOverwritten(worktree: string, target: string, git: Git): void {
  const tree = git(['write-tree']).trim()
  const blocking = new Set<string>()
  const diff = git(['diff-tree', '-r', '-z', '--no-renames', '--diff-filter=AT', tree, target]).split('\0')
  for (let i = 0; i + 1 < diff.length; i += 2) {
    const [, mode, , , status] = (diff[i] ?? '').split(' ')
    const path = diff[i + 1] ?? ''
    // A nested repository is saved only as the id of its commit. The reset deletes
    // it to make room for a file, but leaves it alone where the target has a submodule.
    if (mode !== '160000') {
      const nested = nestedRepository(worktree, path)
      if (nested !== undefined) {
        throw new Error(`the reset would replace the nested git repository ${nested}; move it away first`)
      }
    }
    if (status !== 'A') continue
    // The file itself, or an ancestor that is not a directory.
    for (let at = path; at !== '' && at !== '.'; at = dirname(at)) {
      const stat = statAt(join(worktree, at))
      if (!stat) continue
      if (at === path || !stat.isDirectory()) blocking.add(at)
      break
    }
  }
  if (blocking.size > 0) {
    git(['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], [...blocking].join('\0'))
  }
}

/** The first git repository at or below a directory. */
function nestedRepository(worktree: string, path: string): string | undefined {
  if (statAt(join(worktree, path))?.isDirectory() !== true) return undefined
  const entries = readdirSync(join(worktree, path), { withFileTypes: true })
  if (entries.some((entry) => entry.name === '.git')) return path
  for (const entry of entries) {
    const nested = entry.isDirectory() ? nestedRepository(worktree, `${path}/${entry.name}`) : undefined
    if (nested !== undefined) return nested
  }
  return undefined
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
