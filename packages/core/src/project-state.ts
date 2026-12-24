import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { safeText } from './safe-text'
import { projectRoot } from './trust'

/** A path below `.ravenclaw` that a symlink of the project leads somewhere else. */
export class ProjectPathError extends Error {}

/**
 * Throws unless `path` (relative to `root`) can be written without leaving the project. A clone can
 * bring symlinks, and RavenClaw writes below `.ravenclaw` without asking. A folder may be a link
 * inside the project; a file may not be a link at all. Call it right before the write.
 */
export function assertProjectPath(root: string, path: string, kind: 'file' | 'folder' = 'file'): string {
  const start = realpathSync(root)
  const project = projectRoot(start)
  const inside = (target: string) => [start, project].some((dir) => target === dir || target.startsWith(dir + sep))
  const parts = relative(resolve(root), resolve(root, path)).split(sep)
  let at = start
  for (const [index, part] of parts.entries()) {
    at = join(at, part)
    const isLast = kind === 'file' && index === parts.length - 1
    const refuse = () => new ProjectPathError(
      `${safeText(join(root, ...parts.slice(0, index + 1)))} is a symbolic link${isLast ? '' : ' that leaves the project'}, so RavenClaw does not write there`,
    )
    if (!isLink(at)) continue
    if (isLast) throw refuse()
    const target = realpathOf(at)
    if (target === undefined || !inside(target) || target.split(sep).includes('.git')) throw refuse()
    at = target
  }
  if (!inside(at)) throw new ProjectPathError(`${safeText(at)} is outside the project`)
  return at
}

/** Creates a folder of the project. */
export function makeProjectDir(root: string, path: string): void {
  mkdirSync(assertProjectPath(root, path, 'folder'), { recursive: true })
}

/** Writes a file of the project. `create` fails when it exists. */
export function writeProjectFile(root: string, path: string, content: string, mode: 'replace' | 'create' = 'replace'): void {
  makeProjectDir(root, dirname(path))
  const { O_WRONLY, O_CREAT, O_EXCL, O_TRUNC, O_NOFOLLOW } = constants
  const fd = openSync(assertProjectPath(root, path), O_WRONLY | O_CREAT | O_NOFOLLOW | (mode === 'create' ? O_EXCL : O_TRUNC), 0o666)
  try {
    writeFileSync(fd, content, 'utf8')
  } finally {
    closeSync(fd)
  }
}

/** Moves a folder within the project. */
export function moveProjectPath(root: string, from: string, to: string): void {
  makeProjectDir(root, dirname(to))
  renameSync(assertProjectPath(root, from), assertProjectPath(root, to))
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

function realpathOf(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}
