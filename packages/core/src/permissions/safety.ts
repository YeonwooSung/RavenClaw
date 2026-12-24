import { readdirSync, readlinkSync, realpathSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { PermissionDecision, Turn } from '../types'
import { ravenclawHome } from '../home'
import { TRUST_STORE_FILE } from '../trust'
import { resolveExisting } from './modes'
import { PROJECT_RULES_FILE } from './rules'

const WRITE_TOOLS = new Set(['Edit', 'Write', 'ApplyPatch', 'NotebookEdit'])

export function safetyCheck(
  name: string,
  input: unknown,
  cwd: string,
): Extract<PermissionDecision, { behavior: 'deny' }> | undefined {
  if (!WRITE_TOOLS.has(name)) return undefined
  for (const raw of writePaths(name, input)) {
    const resolved = resolveExisting(cwd, raw)
    const candidates = [raw, resolved, resolve(cwd, raw)]
    if (candidates.some(isGitDirWrite)) {
      return { behavior: 'deny', reason: 'safety', message: 'writes under .git/ are denied' }
    }
    if (candidates.some(isCredentialPath)) {
      return { behavior: 'deny', reason: 'safety', message: 'writes to credential files are denied' }
    }
    if (candidates.some((path) => isShellRc(path))) {
      return { behavior: 'deny', reason: 'safety', message: 'writes to shell rc files are denied' }
    }
  }
  return undefined
}

const PROTECTED_DIRS = ['plugins', 'agents']
const PROTECTED_CONFIG = ['permissions.json', 'hooks.json', 'lsp.json', ...PROTECTED_DIRS]
const PROTECTED_HOME_CONFIG = [...PROTECTED_CONFIG, 'config.yaml', '.env', TRUST_STORE_FILE, PROJECT_RULES_FILE]
/** Project config in any directory: a subagent or a later turn may not know every workspace root. */
const PROJECT_CONFIG_PATH = /(?:^|\/)\.ravenclaw\/(?:permissions\.json|hooks\.json|lsp\.json|plugins|agents)(?:\/|$)/
/** Entries read per protected directory when looking for symlinks, nearest first. */
const MAX_LISTED_ENTRIES = 1000

/**
 * True when a file tool would write configuration that grants permissions or runs code:
 * `{permissions,hooks,lsp}.json` and everything under `{plugins,agents}/`, in any `.ravenclaw`
 * directory and in RAVENCLAW_HOME, plus `config.yaml`, `.env` and the project trust files in RAVENCLAW_HOME. Workspace roots
 * are needed only to find config directories and entries that are symlinks.
 */
export function writesProtectedConfig(
  name: string,
  input: unknown,
  turn: Pick<Turn, 'cwd' | 'projectCwd' | 'additionalDirectories'>,
): boolean {
  if (!WRITE_TOOLS.has(name)) return false
  const { cwd } = turn
  const written = writePaths(name, input).flatMap((path) => bothForms(cwd, path))
  if (written.some((path) => PROJECT_CONFIG_PATH.test(posix(path)))) return true
  const hits = (location: string) =>
    bothForms(cwd, location).some((form) => written.some((path) => path === form || path.startsWith(form + sep)))

  const home = resolve(ravenclawHome())
  const configDirs = [cwd, turn.projectCwd ?? cwd, ...(turn.additionalDirectories ?? [])]
    .map((root) => join(resolve(cwd, root), '.ravenclaw'))
  if (PROTECTED_HOME_CONFIG.some((entry) => hits(join(home, entry)))) return true
  if (configDirs.some((dir) => PROTECTED_CONFIG.some((entry) => hits(join(dir, entry))))) return true
  return [...new Set([home, ...configDirs])].some((dir) =>
    PROTECTED_DIRS.some((entry) => listSymlinks(join(dir, entry)).some(hits)))
}

/** Symlinks below `root`, breadth first and bounded. Linked directories are not entered. */
function listSymlinks(root: string): string[] {
  const links: string[] = []
  const dirs = [root]
  let left = MAX_LISTED_ENTRIES
  for (const dir of dirs) {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (left-- <= 0) return links
      const path = join(dir, entry.name)
      if (entry.isSymbolicLink()) links.push(path)
      else if (entry.isDirectory()) dirs.push(path)
    }
  }
  return links
}

/** The path as written and with symlinks resolved, folded for case-insensitive filesystems. */
function bothForms(cwd: string, path: string): string[] {
  return [resolve(cwd, path), followLinks(resolve(cwd, path))].map((form) =>
    form.normalize('NFKC').toUpperCase().toLowerCase())
}

/** Like realpath, but also follows links whose target does not exist yet. */
function followLinks(path: string): string {
  let left = 40
  function follow(current: string): string {
    try {
      return realpathSync(current)
    } catch {
      const parent = dirname(current)
      if (parent === current) return current
      const at = join(follow(parent), basename(current))
      let target: string
      try {
        target = readlinkSync(at)
      } catch {
        return at
      }
      return left-- > 0 ? follow(resolve(dirname(at), target)) : at
    }
  }
  return follow(path)
}

function writePaths(name: string, input: unknown): string[] {
  if (name === 'ApplyPatch') return applyPatchPaths(input)
  const path = pathOf(input)
  return path === undefined ? [] : [path]
}

function applyPatchPaths(input: unknown): string[] {
  if (!input || typeof input !== 'object') return []
  const operations = (input as { operations?: unknown }).operations
  if (!Array.isArray(operations)) return []
  const paths: string[] = []
  for (const operation of operations) {
    if (!operation || typeof operation !== 'object') continue
    const path = (operation as { path?: unknown }).path
    if (typeof path === 'string' && path.length > 0) paths.push(path)
  }
  return paths
}

function pathOf(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const path = (input as { path?: unknown }).path
  return typeof path === 'string' && path.length > 0 ? path : undefined
}

function posix(path: string): string {
  return path.replace(/\\/g, '/')
}

function isGitDirWrite(path: string): boolean {
  return posix(path)
    .split('/')
    .includes('.git')
}

function isCredentialPath(path: string): boolean {
  const n = posix(path)
  const base = basename(n)
  if (base.endsWith('.pem')) return true
  const parts = n.split('/')
  const sshIdx = parts.lastIndexOf('.ssh')
  if (sshIdx >= 0 && base.startsWith('id_')) return true
  return false
}

function isShellRc(path: string): boolean {
  const n = posix(path)
  const home = posix(homedir())
  const rcs = [`${home}/.bashrc`, `${home}/.zshrc`]
  if (rcs.includes(n)) return true
  const base = basename(n)
  return base === '.bashrc' || base === '.zshrc'
}
