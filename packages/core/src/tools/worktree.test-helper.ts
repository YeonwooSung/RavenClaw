import { spawnSync } from 'node:child_process'

// Real Git worktree operations can exceed Bun's default timeout on a busy runner.
export const GIT_WORKTREE_TEST_TIMEOUT_MS = 20_000

export function worktreeTestCommitArgs(...args: string[]): string[] {
  return [
    '-c', 'user.email=test@example.com',
    '-c', 'user.name=Test',
    '-c', 'commit.gpgsign=false',
    'commit', ...args,
  ]
}

export function initWorktreeTestRepo(cwd: string, env?: NodeJS.ProcessEnv): void {
  const commands = [
    ['init', '--template='],
    worktreeTestCommitArgs('--allow-empty', '-m', 'init'),
  ]
  for (const args of commands) {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', env })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`)
  }
}
