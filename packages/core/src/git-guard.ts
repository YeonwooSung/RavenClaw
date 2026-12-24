import { spawnSync } from 'node:child_process'
import type { ProjectTrust } from './trust'

/** Settings that name a command which reading a repository (`status`, `diff`, `log`, `show`) runs. */
const COMMAND_KEYS =
  '^(core\\.fsmonitor|diff\\.external|diff\\..*\\.(command|textconv)|filter\\..*\\.(clean|smudge|process)|gpg\\.(.*\\.)?program)$'

/**
 * Commands that git would run because the repository's own configuration says so. A clone never
 * brings these, but an unpacked archive or a shared folder can. Reading configuration runs nothing.
 */
export function repositoryGitCommands(cwd: string): string[] {
  const result = readConfig(cwd)
  if (result === undefined || result.status === 1) return []
  if (result.status !== 0) return ['git configuration could not be read']
  return result.stdout.split('\n').flatMap((line) => {
    const [, scope, key, value] = /^(\w+)\t(\S+) ?(.*)$/.exec(line) ?? []
    if (key === undefined || (scope !== 'local' && scope !== 'worktree')) return []
    // `core.fsmonitor=true` is git's own daemon, and an empty value is no command.
    return value === '' || /^(true|false|yes|no|on|off|0|1)$/i.test(value ?? '') ? [] : [key]
  })
}

/** Options that turn off hooks and the commands above. They go before the git subcommand. */
export function inertGitOptions(cwd: string): string[] {
  const options = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']
  for (const key of repositoryGitCommands(cwd)) {
    const filter = /^filter\.(.*)\.[^.]+$/.exec(key)?.[1]
    if (filter === undefined) continue
    if (filter.includes('=')) {
      // `-c` ends the name at the first `=`, so it cannot turn this filter off. The missing variable stops git instead.
      options.push(`--config-env=${key}=RAVENCLAW_UNSUPPORTED_FILTER_NAME`)
      continue
    }
    for (const setting of ['clean=', 'smudge=', 'process=', 'required=false']) options.push('-c', `filter.${filter}.${setting}`)
  }
  return options
}

/** For checkouts: in a project that is not trusted, its hooks and filters do not run. */
export function gitOptionsFor(cwd: string, trust: ProjectTrust | undefined): string[] {
  return trust?.trusted === true ? [] : inertGitOptions(cwd)
}

/** Undefined when git cannot be started: it is not installed or `cwd` is gone. */
function readConfig(cwd: string): { status: number | null; stdout: string } | undefined {
  try {
    const result = spawnSync('git', ['config', '--show-scope', '--get-regexp', COMMAND_KEYS], {
      cwd,
      encoding: 'utf8',
      timeout: 2_000,
    })
    return isNotFound(result.error) ? undefined : result
  } catch (error) {
    // Bun 1.1.29 throws what later versions return.
    if (isNotFound(error)) return undefined
    throw error
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT'
}
