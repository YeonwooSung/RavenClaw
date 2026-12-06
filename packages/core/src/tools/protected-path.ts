import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { ravenclawHome } from '../home'

export function isHardDeniedWritePath(absPath: string): boolean {
  const resolved = tryRealpath(absPath)
  if (isShadowPath(absPath) || isShadowPath(resolved)) return true
  if (isSshIdPath(absPath) || isSshIdPath(resolved)) return true
  const deniedDbs = [join(ravenclawHome(), 'state.db'), join(homedir(), '.ravenclaw', 'state.db')]
  return deniedDbs.some((db) => resolved === tryRealpath(db) || absPath === db)
}

function isShadowPath(path: string): boolean {
  const n = path.replace(/\\/g, '/')
  return n === '/etc/shadow' || n === '/private/etc/shadow'
}

function isSshIdPath(path: string): boolean {
  if (!basename(path).startsWith('id_')) return false
  return tryRealpath(dirname(path)) === tryRealpath(join(homedir(), '.ssh'))
}

function tryRealpath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}
