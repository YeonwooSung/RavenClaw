import { lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { safetyCheck } from '../permissions/safety'
import { safeText } from '../safe-text'
import type { ExternalFile, PermissionDecision, ToolContext } from '../types'
import { isHardDeniedWritePath } from './protected-path'
import type { TerminalBackend } from './terminal-backend'

/** Resolve an existing path or its nearest existing parent. Reject dangling links. */
export function resolveFilePath(path: string): string {
  try {
    return realpathSync(path)
  } catch (error) {
    const parent = dirname(path)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('cannot resolve a symbolic link')
    return join(resolveFilePath(parent), basename(path))
  }
}

export function isInsideRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

export function checkFilePermission(
  paths: readonly string[],
  ctx: ToolContext,
  backend: TerminalBackend | undefined,
  usual: PermissionDecision,
): PermissionDecision {
  const externalFiles = new Map<string, ExternalFile>()
  try {
    const root = resolveFilePath(resolve(ctx.turn.cwd))
    for (const input of paths) {
      const path = resolve(ctx.turn.cwd, input)
      const target = resolveFilePath(path)
      if (isInsideRoot(target, root)) continue
      if (backend?.kind === 'docker' || ctx.turn.terminalBackend === 'docker') {
        return { behavior: 'deny', reason: 'safety', message: 'outside workspace: Docker file access is restricted to the workspace' }
      }
      assertRegularExternalFile({ path, target })
      externalFiles.set(path, { path, target })
    }
  } catch (error) {
    return { behavior: 'deny', reason: 'safety', message: error instanceof Error ? error.message : String(error) }
  }
  if (externalFiles.size === 0) return usual
  const files = [...externalFiles.values()]
  const action = usual.behavior === 'ask' ? usual.message : 'Read this file?'
  return {
    behavior: 'ask',
    message: `${action} Access outside the workspace requires approval for this operation.\n${files.map(({ target }) => safeText(JSON.stringify(target))).join('\n')}`,
    externalFiles: files,
  }
}

export function assertRegularExternalFile(file: ExternalFile): string {
  if (resolveFilePath(file.path) !== file.target || resolveFilePath(file.target) !== file.target) {
    throw new Error('external file target changed; request approval again')
  }
  for (const path of [file.path, file.target]) {
    const denied = safetyCheck('Write', { path }, '/')
    if (denied) throw new Error(denied.message)
    if (isHardDeniedWritePath(path)) throw new Error('access denied to protected path')
  }
  const stat = statSync(file.target, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error('external access requires a regular file without hard links')
  }
  return file.target
}
