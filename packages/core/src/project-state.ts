import { lstatSync, mkdirSync, realpathSync, renameSync, writeFileSync, type Stats } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { safeText } from './safe-text'
import { replaceFile } from './state-file'
import { projectRoot } from './trust'

/** A path below `.ravenclaw` that leads somewhere else or that the project already uses. */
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

/** Throws when a folder that git is about to create exists: git would follow a link to an empty one. Call it right before. */
export function assertNewProjectPath(root: string, path: string): void {
  if (statOf(assertProjectPath(root, path)) !== undefined) {
    throw new ProjectPathError(`${safeText(join(root, path))} already exists, so RavenClaw does not create it`)
  }
}

/** Writes a file of the project as a new one, because the old one could be a hard link. `create` fails when it exists. */
export function writeProjectFile(root: string, path: string, content: string, mode: 'replace' | 'create' = 'replace'): void {
  makeProjectDir(root, dirname(path))
  const target = assertProjectPath(root, path)
  if (mode === 'create') return writeFileSync(target, content, { flag: 'wx' })
  const old = statOf(target)
  // A new file would take its place, because only the folder decides about that.
  if (old !== undefined && (old.mode & 0o200) === 0) {
    throw new ProjectPathError(`${safeText(join(root, path))} is read-only, so RavenClaw does not write it`)
  }
  replaceFile(target, content, old === undefined ? undefined : old.mode & 0o777)
}

/** Moves a folder within the project. */
export function moveProjectPath(root: string, from: string, to: string): void {
  makeProjectDir(root, dirname(to))
  renameSync(assertProjectPath(root, from), assertProjectPath(root, to))
}

const isLink = (path: string) => statOf(path)?.isSymbolicLink() === true

/** Of the path itself, not of what a link names. Undefined when nothing is there. */
function statOf(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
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
