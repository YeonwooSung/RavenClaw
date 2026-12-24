import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { ravenclawHome } from './home'
import { withFileLock, writeFileAtomic } from './state-file'
import type { Turn } from './types'

export const TRUST_STORE_FILE = 'trusted-projects.json'

/** Set in every shell the Bash tool starts. `raven trust` and `--trust-project` refuse to run there. */
export const AGENT_SHELL_ENV = 'RAVENCLAW_AGENT_SHELL'

/** A session decides once, when it opens. `/new` keeps the engine and so its decision. */
export const TRUST_ADVICE =
  'If you trust the project, run `raven trust` in it. Then restart raven or use `/resume <id>`; `/new` is not enough. Restart `raven serve` and bots.'

const LOCK_WAIT_MS = 8_000

/** Links and config files under `.git` are short; anything larger is not one. */
const MAX_LINK_BYTES = 8192

/**
 * Whether the files of a project may run code or grant permissions. A session decides this once,
 * when it opens, and passes the same value to every loader and to its child agents.
 */
export interface ProjectTrust {
  /** What the trust store records: see `projectRoot`. */
  root: string
  trusted: boolean
}

export interface TrustedProject {
  path: string
  trustedAt: string
}

export function untrustedProject(cwd: string): ProjectTrust {
  return { root: projectRoot(cwd), trusted: false }
}

/** The decision of the session this turn belongs to. A turn made without one is not trusted. */
export function turnTrust(turn: Pick<Turn, 'cwd' | 'projectCwd' | 'projectTrust'>): ProjectTrust {
  return turn.projectTrust ?? untrustedProject(turn.projectCwd ?? turn.cwd)
}

/** `trustedRoot` is a root trusted for this process only (`--trust-project`). */
export function resolveProjectTrust(
  cwd: string,
  opts?: { home?: string | undefined; trustedRoot?: string | undefined },
): ProjectTrust {
  const root = projectRoot(cwd)
  if (opts?.trustedRoot === root) return { root, trusted: true }
  const stored = readTrustStore(opts?.home ?? ravenclawHome())
  return { root, trusted: stored?.some((project) => project.path === root) === true }
}

/** Trusted projects, or undefined when the file is there but cannot be used. Then nothing is trusted. */
export function readTrustStore(home = ravenclawHome()): TrustedProject[] | undefined {
  let raw: string
  try {
    raw = readFileSync(join(home, TRUST_STORE_FILE), 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined
  }
  try {
    const { projects } = JSON.parse(raw) as { projects?: unknown }
    return Array.isArray(projects) && projects.every(isTrustedProject) ? projects : undefined
  } catch {
    return undefined
  }
}

/** Returns false when the store already says so. Throws when the store is damaged or cannot be written. */
export function setProjectTrust(root: string, trusted: boolean, home = ravenclawHome()): boolean {
  const path = join(home, TRUST_STORE_FILE)
  mkdirSync(home, { recursive: true })
  // Two terminals may write at once, and losing a `--revoke` would leave the project trusted.
  return withFileLock('trust store', `${path}.lock`, LOCK_WAIT_MS, () => updateTrustStore(path, root, trusted, home))
}

function updateTrustStore(path: string, root: string, trusted: boolean, home: string): boolean {
  const stored = readTrustStore(home)
  if (!stored) throw new Error(`${path} is not a valid trust store, so no project is trusted. Fix it or delete it.`)
  if (stored.some((project) => project.path === root) === trusted) return false
  const projects = trusted
    ? [...stored, { path: root, trustedAt: new Date().toISOString() }]
    : stored.filter((project) => project.path !== root)
  writeFileAtomic(path, `${JSON.stringify({ projects }, null, 2)}\n`, 0o600)
  return true
}

/**
 * The folder that trust is recorded for, as a real path: the nearest git root at or above `cwd`, or
 * `cwd` itself outside git. A linked worktree belongs to its main repository, but only when that
 * repository lists it. A submodule, a bare repository and a broken `.git` are their own project.
 *
 * Reads files only. Running git here could run commands that the repository configures.
 */
export function projectRoot(cwd: string): string {
  const start = realpath(cwd) ?? resolve(cwd)
  for (let dir = start; ; dir = dirname(dir)) {
    const root = gitRootAt(dir)
    if (root !== undefined) return root
    if (dirname(dir) === dir) return start
  }
}

function gitRootAt(dir: string): string | undefined {
  try {
    // A symlink is not followed: it could lend this folder the `.git` file of a real worktree.
    const entry = lstatSync(join(dir, '.git'))
    return (entry.isFile() ? mainRepositoryOf(dir) : undefined) ?? dir
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return dir
    return isGitDir(dir) ? dir : undefined
  }
}

/** The project of the repository that lists `dir` as a linked worktree. Undefined when none does. */
function mainRepositoryOf(dir: string): string | undefined {
  // <common>/worktrees/<id> holds `gitdir`, which names this worktree. Only the owner of the main
  // repository can write there, so a copied or invented `.git` file does not get past this.
  const admin = gitDirOf(dir)
  if (admin === undefined || basename(dirname(admin)) !== 'worktrees') return undefined
  const common = dirname(dirname(admin))
  if (!isGitDir(common) || linkTarget(admin, 'commondir') !== common) return undefined
  const listed = readShort(join(admin, 'gitdir'))?.trim()
  if (!listed || basename(listed) !== '.git' || realpath(dirname(resolve(admin, listed))) !== dir) return undefined
  if (basename(common) === '.git') return dirname(common)

  // The git directory of a submodule names its checkout, which has to point back.
  const configured = /^\s*worktree\s*=\s*"?(.+?)"?\s*$/m.exec(readShort(join(common, 'config')) ?? '')?.[1]
  const checkout = configured === undefined ? undefined : realpath(resolve(common, configured))
  return checkout !== undefined && gitDirOf(checkout) === common ? checkout : common
}

/** Where a `.git` file points. */
function gitDirOf(dir: string): string | undefined {
  const target = /^gitdir: (.+?)\r?\n?$/.exec(readShort(join(dir, '.git')) ?? '')?.[1]
  return target === undefined ? undefined : realpath(resolve(dir, target))
}

function linkTarget(dir: string, name: string): string | undefined {
  const target = readShort(join(dir, name))?.trim()
  return target ? realpath(resolve(dir, target)) : undefined
}

function isGitDir(dir: string): boolean {
  try {
    return statSync(join(dir, 'HEAD')).isFile() &&
      statSync(join(dir, 'objects')).isDirectory() &&
      statSync(join(dir, 'refs')).isDirectory()
  } catch {
    return false
  }
}

function readShort(path: string): string | undefined {
  try {
    const entry = lstatSync(path)
    return entry.isFile() && entry.size <= MAX_LINK_BYTES ? readFileSync(path, 'utf8') : undefined
  } catch {
    return undefined
  }
}

function realpath(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    return undefined
  }
}

function isTrustedProject(value: unknown): value is TrustedProject {
  if (!value || typeof value !== 'object') return false
  const { path, trustedAt } = value as { path?: unknown; trustedAt?: unknown }
  return typeof path === 'string' && isAbsolute(path) && typeof trustedAt === 'string'
}
