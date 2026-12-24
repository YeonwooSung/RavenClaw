import { chmodSync, mkdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const LOCK_POLL_MS = 5
const STALE_LOCK_MS = 5_000

/** Runs `fn` while this process owns the folder `lockDir`. Throws when another one keeps it for `waitMs`. */
export function withFileLock<T>(name: string, lockDir: string, waitMs: number, fn: () => T): T {
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      mkdirSync(lockDir)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    try {
      if (Date.now() - statSync(lockDir).mtimeMs > STALE_LOCK_MS) {
        rmdirSync(lockDir)
        continue
      }
    } catch {
      // The lock vanished or is not a folder.
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${name} lock: ${lockDir}`)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS)
  }
  try {
    return fn()
  } finally {
    try {
      rmdirSync(lockDir)
    } catch {
      // It counts as stale soon.
    }
  }
}

/** Replaces a file in one step, so that readers see the old or the new content. Follows a link the user made. */
export function writeFileAtomic(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  let target = path
  try {
    target = realpathSync(path)
    mode ??= statSync(target).mode & 0o777
  } catch {
    // It does not exist yet.
  }
  replaceFile(target, content, mode)
}

/** Puts a new file at `path`, so that a link there is replaced and never followed. */
export function replaceFile(path: string, content: string, mode?: number): void {
  const draft = `${path}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(draft, content, { flag: 'wx', ...(mode !== undefined ? { mode } : {}) })
    // The umask applied above.
    if (mode !== undefined) chmodSync(draft, mode)
    renameSync(draft, path)
  } catch (error) {
    rmSync(draft, { force: true })
    throw error
  }
}
