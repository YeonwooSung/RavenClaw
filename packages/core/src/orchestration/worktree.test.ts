import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

describe('child worktree cleanup keeps commits', () => {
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
    expect(gitStatus(cwd, ['branch', 'raven/child-abcdef12'])).toBe(0)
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

  test('a child that left its shadow behind detached keeps both lines of work', () => {
    const { cwd, shadow, handle } = stackedChild()
    const onShadow = commitFile(handle.cwd, 'one.txt')
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--detach', 'HEAD~1'])).toBe(0)
    const detached = commitFile(handle.cwd, 'two.txt')
    const report = handle.cleanup()
    expect(report.pruned).toBe(true)
    expect(git(cwd, ['rev-parse', shadow])).toBe(onShadow)
    expect(git(cwd, ['rev-parse', 'raven/child-abcdef12'])).toBe(detached)
    expect(report.commits?.map((row) => row.head).sort()).toEqual([onShadow, detached].sort())
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('commits left on a detached HEAD before a checkout get a branch', () => {
    const { cwd, handle } = detachedChild()
    const first = commitFile(handle.cwd, 'one.txt')
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--detach', 'HEAD~1'])).toBe(0)
    const second = commitFile(handle.cwd, 'two.txt')
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--detach', 'HEAD~1'])).toBe(0)
    const report = handle.cleanup()
    expect(report.pruned).toBe(true)
    expect(branches(cwd)).toEqual(['raven/child-abcdef12', 'raven/child-abcdef12-2'])
    const tips = branches(cwd).map((name) => git(cwd, ['rev-parse', name]))
    expect(tips.sort()).toEqual([first, second].sort())
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('commits dropped by a hard reset get a branch, an amended original does not', () => {
    const { cwd, handle } = detachedChild()
    commitFile(handle.cwd, 'one.txt')
    expect(gitStatus(handle.cwd, worktreeTestCommitArgs('--amend', '-m', 'amended'))).toBe(0)
    const amended = git(handle.cwd, ['rev-parse', 'HEAD'])
    expect(gitStatus(handle.cwd, ['reset', '-q', '--hard', 'HEAD~1'])).toBe(0)
    expect(handle.cleanup().pruned).toBe(true)
    expect(branches(cwd)).toEqual(['raven/child-abcdef12'])
    expect(git(cwd, ['rev-parse', 'raven/child-abcdef12'])).toBe(amended)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('visiting an existing branch reports no commits', () => {
    const { cwd, handle } = detachedChild()
    commitFile(cwd, 'main.txt')
    const main = git(cwd, ['rev-parse', 'HEAD'])
    expect(gitStatus(handle.cwd, ['checkout', '-q', '--detach', main])).toBe(0)
    expect(handle.cleanup()).toEqual({ path: handle.cwd, dirty: false, pruned: true })
    expect(branches(cwd)).toEqual([])
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('the report never names the shadow branch it deletes', () => {
    const { cwd, shadow, handle } = stackedChild()
    expect(gitStatus(handle.cwd, ['checkout', '-q', '-b', 'zz'])).toBe(0)
    const head = commitFile(handle.cwd, 'one.txt')
    const later = git(handle.cwd, [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit-tree', '-p', head, '-m', 'later', 'HEAD^{tree}',
    ])
    expect(gitStatus(cwd, ['branch', '-f', 'zz-later', later])).toBe(0)
    expect(gitStatus(handle.cwd, ['checkout', '-q', '-B', shadow, 'zz-later'])).toBe(0)
    const report = handle.cleanup()
    expect(report.pruned).toBe(true)
    expect(report.commits).toEqual([{ branch: 'zz', count: 1, head, merge: 'git merge zz' }])
    expect(branches(cwd)).toEqual(['raven/parent'])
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
    expect(git(cwd, ['rev-parse', 'raven/child-busy0000'])).toBe(head)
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
