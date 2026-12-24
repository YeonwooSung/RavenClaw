import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionJob } from '../types'
import { shadowBranchName } from '../tools/session-worktree'
import {
  GIT_WORKTREE_TEST_TIMEOUT_MS,
  initWorktreeTestRepo,
  worktreeTestCommitArgs,
} from '../tools/worktree.test-helper'
import { isWorktreeDirty, prepareChildWorktree } from './worktree'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function gitSpawnEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  return env
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitSpawnEnv() })
  return (result.stdout ?? '').trim()
}

function gitStatus(cwd: string, args: string[]): number | null {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: gitSpawnEnv() }).status
}

function initGitRepo(dir: string): void {
  initWorktreeTestRepo(dir, gitSpawnEnv())
}

describe('prepareChildWorktree', () => {
  test('isolation none keeps the parent cwd', () => {
    const cwd = tempDir('ravenclaw-wt-none-')
    const handle = prepareChildWorktree(cwd, 'child-1', 'none')
    expect(handle.cwd).toBe(cwd)
    expect(handle.created).toBe(false)
    expect(handle.cleanup()).toEqual({ path: cwd, dirty: false, pruned: false })
  })

  test('creates a detached worktree then removes it', () => {
    const cwd = tempDir('ravenclaw-wt-git-')
    initGitRepo(cwd)
    const handle = prepareChildWorktree(cwd, 'sess_child', 'worktree')
    const path = join(cwd, '.ravenclaw', 'worktrees', 'sess_child')
    expect(handle.cwd).toBe(path)
    expect(handle.created).toBe(true)
    expect(handle.cleanup()).toEqual({ path, dirty: false, pruned: true })
    expect(existsSync(path)).toBe(false)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('falls back to the parent cwd when it is not a git repo', () => {
    const cwd = tempDir('ravenclaw-wt-nongit-')
    const handle = prepareChildWorktree(cwd, 'sess_child', 'worktree')
    expect(handle.cwd).toBe(cwd)
    expect(handle.created).toBe(false)
    expect(handle.cleanup()).toEqual({ path: cwd, dirty: false, pruned: false })
    expect(existsSync(join(cwd, '.ravenclaw', 'worktrees', 'sess_child'))).toBe(false)
  })

  test('child worktree merge-base is the parent shadow tip at spawn', () => {
    const cwd = tempDir('ravenclaw-wt-stack-')
    initGitRepo(cwd)
    const initSha = git(cwd, ['rev-parse', 'HEAD'])
    const parentPath = join(cwd, '.ravenclaw', 'worktrees', 'parent')
    mkdirSync(join(cwd, '.ravenclaw', 'worktrees'), { recursive: true })
    expect(gitStatus(cwd, ['worktree', 'add', '-b', 'raven/parent', parentPath, initSha])).toBe(0)
    writeFileSync(join(parentPath, 'parent.txt'), 'parent tip\n')
    expect(gitStatus(parentPath, ['add', 'parent.txt'])).toBe(0)
    expect(gitStatus(parentPath, worktreeTestCommitArgs('-m', 'parent tip'))).toBe(0)
    const shaP = git(parentPath, ['rev-parse', 'HEAD'])
    expect(shaP).not.toBe(initSha)

    const parentJob: SessionJob = {
      baseBranch: git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'HEAD',
      shadowBranch: 'raven/parent',
      baseCommitSha: initSha,
      worktreePath: parentPath,
    }
    const handle = prepareChildWorktree(cwd, 'sess_child_stack', 'worktree', parentJob)
    expect(handle.created).toBe(true)
    expect(handle.job?.baseBranch).toBe(parentJob.shadowBranch)
    expect(handle.job?.shadowBranch).toBe(shadowBranchName('sess_child_stack'))
    expect(handle.job?.baseCommitSha).toBe(shaP)
    expect(handle.job?.worktreePath).toBe(handle.cwd)
    expect(git(handle.cwd, ['merge-base', 'HEAD', parentJob.shadowBranch])).toBe(shaP)
    expect(git(handle.cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(handle.job?.shadowBranch)

    handle.cleanup()
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('cleanup keeps a dirty worktree', () => {
    const cwd = tempDir('ravenclaw-wt-dirty-')
    initGitRepo(cwd)
    const handle = prepareChildWorktree(cwd, 'sess_dirty', 'worktree')
    writeFileSync(join(handle.cwd, 'scratch.txt'), 'keep me\n')
    expect(handle.cleanup()).toEqual({
      path: handle.cwd,
      dirty: true,
      pruned: false,
    })
    expect(existsSync(handle.cwd)).toBe(true)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('stacked child cleanup deletes raven/* branch when pruned', () => {
    const cwd = tempDir('ravenclaw-wt-gc-clean-')
    initGitRepo(cwd)
    const initSha = git(cwd, ['rev-parse', 'HEAD'])
    const parentPath = join(cwd, '.ravenclaw', 'worktrees', 'parent_gc')
    mkdirSync(join(cwd, '.ravenclaw', 'worktrees'), { recursive: true })
    expect(gitStatus(cwd, ['worktree', 'add', '-b', 'raven/parent_gc', parentPath, initSha])).toBe(0)
    const parentJob: SessionJob = {
      baseBranch: git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'HEAD',
      shadowBranch: 'raven/parent_gc',
      baseCommitSha: initSha,
      worktreePath: parentPath,
    }
    const childId = 'sess_child_gc_clean'
    const shadow = shadowBranchName(childId)
    const handle = prepareChildWorktree(cwd, childId, 'worktree', parentJob)
    expect(handle.created).toBe(true)
    expect(handle.job?.shadowBranch).toBe(shadow)
    expect(gitStatus(cwd, ['show-ref', '--verify', `refs/heads/${shadow}`])).toBe(0)

    const report = handle.cleanup()
    expect(report).toEqual({ path: handle.cwd, dirty: false, pruned: true })
    expect(existsSync(handle.cwd)).toBe(false)
    expect(git(cwd, ['branch', '--list', shadow])).toBe('')
    expect(gitStatus(cwd, ['show-ref', '--verify', `refs/heads/${shadow}`])).not.toBe(0)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('stacked child dirty cleanup keeps path and leftoverBranch', () => {
    const cwd = tempDir('ravenclaw-wt-gc-dirty-')
    initGitRepo(cwd)
    const initSha = git(cwd, ['rev-parse', 'HEAD'])
    const parentPath = join(cwd, '.ravenclaw', 'worktrees', 'parent_gc_dirty')
    mkdirSync(join(cwd, '.ravenclaw', 'worktrees'), { recursive: true })
    expect(
      gitStatus(cwd, ['worktree', 'add', '-b', 'raven/parent_gc_dirty', parentPath, initSha]),
    ).toBe(0)
    const parentJob: SessionJob = {
      baseBranch: git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'HEAD',
      shadowBranch: 'raven/parent_gc_dirty',
      baseCommitSha: initSha,
      worktreePath: parentPath,
    }
    const childId = 'sess_child_gc_dirty'
    const shadow = shadowBranchName(childId)
    const handle = prepareChildWorktree(cwd, childId, 'worktree', parentJob)
    expect(handle.created).toBe(true)
    writeFileSync(join(handle.cwd, 'scratch.txt'), 'keep me\n')

    const report = handle.cleanup()
    expect(report).toEqual({
      path: handle.cwd,
      dirty: true,
      pruned: false,
      leftoverBranch: shadow,
    })
    expect(existsSync(handle.cwd)).toBe(true)
    expect(gitStatus(cwd, ['show-ref', '--verify', `refs/heads/${shadow}`])).toBe(0)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)
})

function commitFile(cwd: string, name: string): string {
  writeFileSync(join(cwd, name), `${name}\n`)
  expect(gitStatus(cwd, ['add', name])).toBe(0)
  expect(gitStatus(cwd, worktreeTestCommitArgs('-m', `add ${name}`))).toBe(0)
  return git(cwd, ['rev-parse', 'HEAD'])
}

function detachedChild(id = 'abcdef12-3456'): { cwd: string; handle: ReturnType<typeof prepareChildWorktree> } {
  const cwd = tempDir('ravenclaw-wt-commit-')
  initGitRepo(cwd)
  const handle = prepareChildWorktree(cwd, id, 'worktree')
  expect(handle.created).toBe(true)
  return { cwd, handle }
}

function stackedChild(id = 'abcdef12-3456'): {
  cwd: string
  shadow: string
  parentPath: string
  handle: ReturnType<typeof prepareChildWorktree>
} {
  const cwd = tempDir('ravenclaw-wt-commit-stack-')
  initGitRepo(cwd)
  const base = git(cwd, ['rev-parse', 'HEAD'])
  const parentPath = join(cwd, '.ravenclaw', 'worktrees', 'parent')
  expect(gitStatus(cwd, ['worktree', 'add', '-b', 'raven/parent', parentPath, base])).toBe(0)
  const handle = prepareChildWorktree(cwd, id, 'worktree', {
    baseBranch: 'main',
    shadowBranch: 'raven/parent',
    baseCommitSha: base,
    worktreePath: parentPath,
  })
  expect(handle.job).toBeDefined()
  return { cwd, shadow: shadowBranchName(id), parentPath, handle }
}

function branches(cwd: string): string[] {
  return git(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/raven']).split('\n').filter(Boolean)
}

function saved(cwd: string, id = 'abcdef12-3456'): string[] {
  return git(cwd, ['for-each-ref', '--format=%(objectname)', `refs/raven/saved/${id}/`]).split('\n').filter(Boolean)
}

function identity(...args: string[]): string[] {
  return ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args]
}

const SAVED_1 = 'refs/raven/saved/abcdef12-3456/1'

describe('child worktree cleanup keeps commits', () => {
  test('commits left before an orphan checkout are saved', () => {
    const { cwd, handle } = detachedChild()
    const left = commitFile(handle.cwd, 'one.txt')
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--orphan', 'pages'])).toBe(0)
    expect(gitStatus(handle.cwd, worktreeTestCommitArgs('-m', 'pages'))).toBe(0)
    const pages = git(handle.cwd, ['rev-parse', 'HEAD'])
    const report = handle.cleanup()
    expect(report.pruned).toBe(true)
    expect(report.commits).toEqual([{ branch: 'pages', count: 1, head: pages, merge: 'git merge pages' }])
    expect(report.leftBehind).toEqual({ count: 1, refs: [SAVED_1], inspect: `git log ${SAVED_1}` })
    expect(saved(cwd)).toEqual([left])
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('commits left before rebasing another branch are saved', () => {
    const { cwd, handle } = detachedChild()
    const base = git(cwd, ['rev-parse', 'HEAD'])
    expect(gitStatus(handle.cwd, ['checkout', '-q', '-b', 'feature'])).toBe(0)
    commitFile(handle.cwd, 'feature.txt')
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--detach', base])).toBe(0)
    const left = commitFile(handle.cwd, 'one.txt')
    commitFile(cwd, 'main.txt')
    expect(gitStatus(handle.cwd, identity('rebase', '-q', git(cwd, ['rev-parse', 'HEAD']), 'feature'))).toBe(0)
    const report = handle.cleanup()
    expect(report.pruned).toBe(true)
    expect(report.commits?.map((row) => row.branch)).toEqual(['feature'])
    expect(saved(cwd)).toContain(left)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a soft-reset squash gives one merge row and a separate left-behind entry', () => {
    const { cwd, handle } = detachedChild()
    const draft = commitFile(handle.cwd, 'one.txt')
    expect(gitStatus(handle.cwd, ['reset', '-q', '--soft', 'HEAD~1'])).toBe(0)
    expect(gitStatus(handle.cwd, worktreeTestCommitArgs('-m', 'final'))).toBe(0)
    const head = git(handle.cwd, ['rev-parse', 'HEAD'])
    const report = handle.cleanup()
    expect(report.commits).toEqual([
      { branch: 'raven/child-abcdef12', count: 1, head, merge: 'git merge raven/child-abcdef12' },
    ])
    expect(report.leftBehind?.refs).toEqual([SAVED_1])
    expect(branches(cwd)).toEqual(['raven/child-abcdef12'])
    expect(saved(cwd)).toEqual([draft])
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('commits dropped by a hard reset are saved without a merge command', () => {
    const { cwd, handle } = detachedChild()
    commitFile(handle.cwd, 'one.txt')
    const top = commitFile(handle.cwd, 'two.txt')
    expect(gitStatus(handle.cwd, ['reset', '-q', '--hard', 'HEAD~2'])).toBe(0)
    const report = handle.cleanup()
    expect(report.pruned).toBe(true)
    expect(JSON.stringify(report)).not.toContain('git merge')
    expect(report.leftBehind).toEqual({ count: 1, refs: [SAVED_1], inspect: `git log ${SAVED_1}` })
    expect(saved(cwd)).toEqual([top])
    expect(branches(cwd)).toEqual([])
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('many amended originals are saved but reported as a count and a prefix', () => {
    const { cwd, handle } = detachedChild()
    commitFile(handle.cwd, 'one.txt')
    for (let i = 0; i < 6; i++) {
      expect(gitStatus(handle.cwd, worktreeTestCommitArgs('--amend', '-m', `take ${i}`))).toBe(0)
    }
    const report = handle.cleanup()
    expect(report.commits).toHaveLength(1)
    expect(saved(cwd)).toHaveLength(6)
    expect(report.leftBehind).toEqual({
      count: 6,
      refs: ['refs/raven/saved/abcdef12-3456/*'],
      inspect: 'git for-each-ref refs/raven/saved/abcdef12-3456/',
    })
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a saved ref that cannot be written keeps the worktree', () => {
    const { cwd, handle } = detachedChild()
    expect(gitStatus(cwd, ['update-ref', 'refs/raven/saved', 'HEAD'])).toBe(0)
    commitFile(handle.cwd, 'one.txt')
    expect(gitStatus(handle.cwd, ['reset', '-q', '--hard', 'HEAD~1'])).toBe(0)
    const report = handle.cleanup()
    expect(report.pruned).toBe(false)
    expect(report.note).toContain('could not save')
    expect(existsSync(handle.cwd)).toBe(true)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a shadow branch left with commits stays, without a merge command for it', () => {
    const { cwd, shadow, handle } = stackedChild()
    const onShadow = commitFile(handle.cwd, 'one.txt')
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--detach', 'HEAD~1'])).toBe(0)
    const detached = commitFile(handle.cwd, 'two.txt')
    const report = handle.cleanup()
    expect(report.pruned).toBe(true)
    expect(report.leftoverBranch).toBe(shadow)
    expect(git(cwd, ['rev-parse', shadow])).toBe(onShadow)
    expect(report.commits?.map((row) => [row.branch, row.head])).toEqual([['raven/child-abcdef12', detached]])
    expect(report.leftBehind).toEqual({ count: 1, refs: [shadow], inspect: `git log ${shadow}` })
    expect(saved(cwd)).toEqual([])
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a shadow branch another branch contains is deleted and the other one named', () => {
    const { cwd, handle } = stackedChild()
    const head = commitFile(handle.cwd, 'one.txt')
    expect(gitStatus(handle.cwd, ['branch', 'copy'])).toBe(0)
    const report = handle.cleanup()
    expect(report).toEqual({
      path: handle.cwd,
      dirty: false,
      pruned: true,
      commits: [{ branch: 'copy', count: 1, head, merge: 'git merge copy' }],
    })
    expect(branches(cwd)).toEqual(['raven/parent'])
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('an unused shadow branch is deleted after an orphan checkout', () => {
    const { cwd, shadow, handle } = stackedChild()
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--detach'])).toBe(0)
    const left = commitFile(handle.cwd, 'one.txt')
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--orphan', 'pages'])).toBe(0)
    expect(gitStatus(handle.cwd, worktreeTestCommitArgs('-m', 'pages'))).toBe(0)
    const report = handle.cleanup()
    expect(report.leftoverBranch).toBeUndefined()
    expect(report.leftBehind?.refs).toEqual([SAVED_1])
    expect(saved(cwd)).toEqual([left])
    expect(branches(cwd)).not.toContain(shadow)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a shadow branch a copy holds is deleted after moving back to the base', () => {
    const { cwd, shadow, handle } = stackedChild()
    commitFile(handle.cwd, 'one.txt')
    expect(gitStatus(handle.cwd, ['branch', 'copy'])).toBe(0)
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--detach'])).toBe(0)
    const left = commitFile(handle.cwd, 'two.txt')
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--detach', 'HEAD~2'])).toBe(0)
    const report = handle.cleanup()
    expect(report.leftoverBranch).toBeUndefined()
    expect(report.leftBehind?.refs).toEqual([SAVED_1])
    expect(saved(cwd)).toEqual([left])
    expect(branches(cwd)).not.toContain(shadow)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a reflog entry whose object is gone is ignored', () => {
    const { handle } = detachedChild()
    const log = git(handle.cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'logs/HEAD'])
    const head = git(handle.cwd, ['rev-parse', 'HEAD'])
    const gone = 'deadbeef'.repeat(5)
    appendFileSync(log, `${head} ${gone} T <t@e> 1 +0000\treset: x\n${gone} ${head} T <t@e> 2 +0000\treset: y\n`)
    expect(handle.cleanup()).toEqual({ path: handle.cwd, dirty: false, pruned: true })
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a very long orphaned history is still checked and kept', () => {
    const { cwd, handle } = detachedChild()
    const stream = Array.from({ length: 30_000 }, (_, i) =>
      `commit refs/heads/big\nmark :${i + 1}\ncommitter T <t@e> ${1_700_000_000 + i} +0000\ndata 1\nx\n`).join('')
    const imported = spawnSync('git', ['fast-import', '--quiet'], { cwd, input: stream, env: gitSpawnEnv() })
    expect(imported.status).toBe(0)
    const head = git(cwd, ['rev-parse', 'big'])
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--detach', head])).toBe(0)
    expect(gitStatus(cwd, ['branch', '-D', 'big'])).toBe(0)
    const report = handle.cleanup()
    expect(report.pruned).toBe(true)
    expect(report.commits?.[0]).toMatchObject({ branch: 'raven/child-abcdef12', count: 30_000, head })
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a taken branch name moves on to the next suffix', () => {
    const { cwd, handle } = detachedChild()
    expect(gitStatus(cwd, ['branch', 'raven/child-abcdef12'])).toBe(0)
    const head = commitFile(handle.cwd, 'one.txt')
    const report = handle.cleanup()
    expect(report.pruned).toBe(true)
    expect(report.commits?.[0]?.branch).toBe('raven/child-abcdef12-2')
    expect(git(cwd, ['rev-parse', 'raven/child-abcdef12-2'])).toBe(head)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a dirty, kept worktree mentions its other leftover commits', () => {
    const { handle } = detachedChild()
    commitFile(handle.cwd, 'one.txt')
    expect(gitStatus(handle.cwd, ['reset', '-q', '--hard', 'HEAD~1'])).toBe(0)
    writeFileSync(join(handle.cwd, 'scratch.txt'), 'x\n')
    const report = handle.cleanup()
    expect(report).toMatchObject({ dirty: true, pruned: false })
    expect(report.leftBehind).toEqual({ count: 1, refs: [], inspect: 'git reflog, run in the kept worktree' })
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a child holding another registered worktree is kept', () => {
    const cwd = tempDir('ravenclaw-wt-nested-')
    initGitRepo(cwd)
    writeFileSync(join(cwd, '.gitignore'), '.ravenclaw\n')
    expect(gitStatus(cwd, ['add', '.gitignore'])).toBe(0)
    expect(gitStatus(cwd, worktreeTestCommitArgs('-m', 'ignore'))).toBe(0)
    const outer = prepareChildWorktree(cwd, 'outer000-1', 'worktree')
    const inner = prepareChildWorktree(outer.cwd, 'inner000-1', 'worktree')
    writeFileSync(join(inner.cwd, 'scratch.txt'), 'x\n')
    expect(inner.cleanup().dirty).toBe(true)
    const report = outer.cleanup()
    expect(report).toMatchObject({ dirty: false, pruned: false })
    expect(report.note).toContain('inner000-1')
    expect(existsSync(join(inner.cwd, 'scratch.txt'))).toBe(true)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a detached child gets a branch at HEAD before removal', () => {
    const { cwd, handle } = detachedChild()
    commitFile(handle.cwd, 'one.txt')
    const head = commitFile(handle.cwd, 'two.txt')
    expect(handle.cleanup()).toEqual({
      path: handle.cwd,
      dirty: false,
      pruned: true,
      commits: [{ branch: 'raven/child-abcdef12', count: 2, head, merge: 'git merge raven/child-abcdef12' }],
    })
    expect(existsSync(handle.cwd)).toBe(false)
    expect(git(cwd, ['rev-parse', 'raven/child-abcdef12'])).toBe(head)
    expect(gitStatus(cwd, ['merge', '--ff-only', 'raven/child-abcdef12'])).toBe(0)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('the worktree stays when the branch cannot be created', () => {
    const { cwd, handle } = detachedChild()
    expect(gitStatus(cwd, ['branch', 'raven/child-abcdef12/blocks'])).toBe(0)
    const head = commitFile(handle.cwd, 'one.txt')
    const report = handle.cleanup()
    expect(report.pruned).toBe(false)
    expect(report.note).toContain('could not create branch raven/child-abcdef12')
    expect(report.commits).toEqual([{ count: 1, head, merge: `git merge ${head}` }])
    expect(git(handle.cwd, ['rev-parse', 'HEAD'])).toBe(head)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a shadow branch with commits is kept and the worktree removed', () => {
    const { cwd, shadow, handle } = stackedChild()
    const head = commitFile(handle.cwd, 'one.txt')
    expect(handle.cleanup()).toEqual({
      path: handle.cwd,
      dirty: false,
      pruned: true,
      leftoverBranch: shadow,
      commits: [{ branch: shadow, count: 1, head, merge: `git merge ${shadow}` }],
    })
    expect(existsSync(handle.cwd)).toBe(false)
    expect(git(cwd, ['rev-parse', shadow])).toBe(head)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('commits on a branch the child created stay there; the unused shadow goes', () => {
    const { cwd, shadow, handle } = stackedChild()
    expect(gitStatus(handle.cwd, ['checkout', '-q', '-b', 'feature'])).toBe(0)
    const head = commitFile(handle.cwd, 'one.txt')
    const report = handle.cleanup()
    expect(report.pruned).toBe(true)
    expect(report.commits).toEqual([{ branch: 'feature', count: 1, head, merge: 'git merge feature' }])
    expect(git(cwd, ['rev-parse', 'feature'])).toBe(head)
    expect(branches(cwd)).toEqual(['raven/parent'])
    expect(shadow).not.toBe('raven/parent')
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('visiting an existing branch reports no commits', () => {
    const { cwd, handle } = detachedChild()
    commitFile(cwd, 'main.txt')
    const main = git(cwd, ['rev-parse', 'HEAD'])
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--detach', main])).toBe(0)
    expect(handle.cleanup()).toEqual({ path: handle.cwd, dirty: false, pruned: true })
    expect(branches(cwd)).toEqual([])
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a dirty worktree with commits is kept and reports them', () => {
    const { shadow, handle } = stackedChild()
    const head = commitFile(handle.cwd, 'one.txt')
    writeFileSync(join(handle.cwd, 'scratch.txt'), 'x\n')
    const report = handle.cleanup()
    expect(report).toMatchObject({ dirty: true, pruned: false, leftoverBranch: shadow })
    expect(report.commits).toEqual([{ branch: shadow, count: 1, head, merge: `git merge ${shadow}` }])
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a git error while checking keeps the worktree and the shadow branch', () => {
    const { cwd, shadow, handle } = stackedChild()
    const log = git(handle.cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'logs/HEAD'])
    rmSync(log)
    const report = handle.cleanup()
    expect(report).toMatchObject({ dirty: false, pruned: false, leftoverBranch: shadow })
    expect(report.note).toContain('could not check')
    expect(existsSync(handle.cwd)).toBe(true)
    expect(gitStatus(cwd, ['show-ref', '--verify', `refs/heads/${shadow}`])).toBe(0)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a repo with reflogs turned off still cleans up and still keeps detached commits', () => {
    const cwd = tempDir('ravenclaw-wt-noreflog-')
    initGitRepo(cwd)
    expect(gitStatus(cwd, ['config', 'core.logAllRefUpdates', 'false'])).toBe(0)
    const idle = prepareChildWorktree(cwd, 'idle0000-1', 'worktree')
    expect(idle.cleanup()).toEqual({ path: idle.cwd, dirty: false, pruned: true })
    const busy = prepareChildWorktree(cwd, 'busy0000-1', 'worktree')
    const head = commitFile(busy.cwd, 'one.txt')
    expect(gitStatus(busy.cwd, ['checkout', '-q', '--detach', 'HEAD~1'])).toBe(0)
    expect(busy.cleanup().pruned).toBe(true)
    expect(saved(cwd, 'busy0000-1')).toEqual([head])
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('an unchanged child is removed after the parent amended the base commit', () => {
    const { cwd, shadow, parentPath, handle } = stackedChild()
    expect(gitStatus(parentPath, worktreeTestCommitArgs('--amend', '--allow-empty', '-m', 'again'))).toBe(0)
    expect(gitStatus(cwd, worktreeTestCommitArgs('--amend', '--allow-empty', '-m', 'again'))).toBe(0)
    expect(handle.cleanup()).toEqual({ path: handle.cwd, dirty: false, pruned: true })
    expect(branches(cwd)).not.toContain(shadow)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a branch name with shell characters is merged by SHA', () => {
    const { handle } = detachedChild()
    expect(gitStatus(handle.cwd, ['checkout', '-q', '-b', 'x;id'])).toBe(0)
    const head = commitFile(handle.cwd, 'one.txt')
    expect(handle.cleanup().commits).toEqual([{ branch: 'x;id', count: 1, head, merge: `git merge ${head}` }])
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)
})

describe('isWorktreeDirty', () => {
  test('is false for a clean git worktree and true when dirty or status fails', () => {
    const cwd = tempDir('ravenclaw-wt-status-')
    initGitRepo(cwd)
    const handle = prepareChildWorktree(cwd, 'sess_status', 'worktree')
    expect(isWorktreeDirty(handle.cwd)).toBe(false)

    writeFileSync(join(handle.cwd, 'scratch.txt'), 'x\n')
    expect(isWorktreeDirty(handle.cwd)).toBe(true)

    const nongit = tempDir('ravenclaw-wt-status-nongit-')
    expect(isWorktreeDirty(nongit)).toBe(true)

    handle.cleanup()
    expect(existsSync(handle.cwd)).toBe(true)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('isWorktreeDirty ignores foreign GIT_DIR', () => {
    const cwd = tempDir('ravenclaw-wt-foreign-')
    initGitRepo(cwd)

    const foreign = join(tempDir('ravenclaw-wt-foreign-gitdir-'), 'not-a-git')
    const prevDir = process.env.GIT_DIR
    const prevWorkTree = process.env.GIT_WORK_TREE
    const prevIndex = process.env.GIT_INDEX_FILE
    process.env.GIT_DIR = foreign
    process.env.GIT_WORK_TREE = tempDir('ravenclaw-wt-foreign-wt-')
    process.env.GIT_INDEX_FILE = join(tempDir('ravenclaw-wt-foreign-index-'), 'index')
    try {
      expect(isWorktreeDirty(cwd)).toBe(false)
      writeFileSync(join(cwd, 'scratch.txt'), 'x\n')
      expect(isWorktreeDirty(cwd)).toBe(true)
    } finally {
      if (prevDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = prevDir
      if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE
      else process.env.GIT_WORK_TREE = prevWorkTree
      if (prevIndex === undefined) delete process.env.GIT_INDEX_FILE
      else process.env.GIT_INDEX_FILE = prevIndex
    }
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)
})
