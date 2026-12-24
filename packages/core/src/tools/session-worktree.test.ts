import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../session/memory-store'
import { maybeCommitJob } from '../session/job'
import type { SessionJob, SessionRecord } from '../types'
import {
  enterSessionWorktree,
  exitSessionWorktree,
  getSessionWorktree,
} from './session-worktree'
import {
  GIT_WORKTREE_TEST_TIMEOUT_MS,
  initWorktreeTestRepo,
  worktreeTestCommitArgs,
} from './worktree.test-helper'

const tempDirs: string[] = []
const sessionIds: string[] = []
let seq = 0
let previousRavenclawHome: string | undefined

beforeEach(() => {
  previousRavenclawHome = process.env.RAVENCLAW_HOME
  process.env.RAVENCLAW_HOME = tempDir('ravenclaw-swt-home-')
})

afterEach(() => {
  try {
    while (sessionIds.length > 0) {
      const id = sessionIds.pop()
      if (id) exitSessionWorktree(id, 'remove', true)
    }
  } finally {
    if (previousRavenclawHome === undefined) delete process.env.RAVENCLAW_HOME
    else process.env.RAVENCLAW_HOME = previousRavenclawHome
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function nextSession(): string {
  const id = `sess_wt_${Date.now()}_${seq++}`
  sessionIds.push(id)
  return id
}

function sessionRecord(id: string, cwd: string): SessionRecord {
  return {
    id,
    createdAt: 1,
    updatedAt: 1,
    cwd,
    model: 'dummy',
    permissionMode: 'default',
    compactGeneration: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    funding: 'byok',
  }
}

function run(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  expect(result.status).toBe(0)
  return result.stdout.trim()
}

function commit(cwd: string, subject: string): string {
  run(cwd, ...worktreeTestCommitArgs('--allow-empty', '-m', subject))
  return run(cwd, 'rev-parse', 'HEAD')
}

function enterRepo(): { cwd: string; sessionId: string; worktree: string; shadow: string; job?: SessionJob } {
  const cwd = tempDir('ravenclaw-swt-commits-')
  initWorktreeTestRepo(cwd)
  const sessionId = nextSession()
  const entered = enterSessionWorktree(sessionId, cwd, 'work')
  expect(entered.ok).toBe(true)
  return { cwd, sessionId, worktree: entered.cwd, shadow: entered.job?.shadowBranch ?? '', job: entered.job }
}

describe('session worktree map', () => {
  test('enter creates a named worktree under .ravenclaw/worktrees', () => {
    const cwd = tempDir('ravenclaw-swt-enter-')
    initWorktreeTestRepo(cwd)
    const sessionId = nextSession()
    const result = enterSessionWorktree(sessionId, cwd, 'iso')
    expect(result.ok).toBe(true)
    expect(result.cwd).toBe(join(cwd, '.ravenclaw', 'worktrees', 'iso'))
    expect(existsSync(join(result.cwd, '.git'))).toBe(true)
    const mapped = getSessionWorktree(sessionId)
    expect(mapped?.originalCwd).toBe(cwd)
    expect(mapped?.worktreePath).toBe(result.cwd)
    expect(mapped?.name).toBe('iso')
    const branch = spawnSync('git', ['-C', result.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8',
    })
    expect(branch.stdout.trim()).not.toBe('HEAD')
    expect(branch.stdout.trim()).toBe(result.job?.shadowBranch)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('enter creates a named raven/* branch and records baseSha', () => {
    const cwd = tempDir('ravenclaw-swt-job-')
    initWorktreeTestRepo(cwd)
    const sessionId = nextSession()
    const result = enterSessionWorktree(sessionId, cwd)
    expect(result.ok).toBe(true)
    expect(result.job?.shadowBranch.startsWith('raven/')).toBe(true)
    const branch = spawnSync('git', ['-C', result.cwd, 'branch', '--show-current'], {
      encoding: 'utf8',
    })
    expect(branch.stdout.trim()).toBe(result.job?.shadowBranch)
    const head = spawnSync('git', ['-C', result.cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
    expect(head.stdout.trim()).toBe(result.job?.baseCommitSha)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('EnterWorktree then loadSession still knows base/shadow/baseSha', async () => {
    const store = createMemoryStore()
    const cwd = tempDir('ravenclaw-swt-persist-')
    initWorktreeTestRepo(cwd)
    const session = sessionRecord(nextSession(), cwd)
    await store.createSession(session)
    const result = enterSessionWorktree(session.id, cwd)
    expect(result.ok).toBe(true)
    session.job = result.job
    await store.upsertSession(session)
    const loaded = await store.loadSession(session.id)
    expect(loaded.session.job?.baseBranch).toBe(result.job?.baseBranch)
    expect(loaded.session.job?.shadowBranch).toBe(result.job?.shadowBranch)
    expect(loaded.session.job?.baseCommitSha).toBe(result.job?.baseCommitSha)
    expect(loaded.session.job?.worktreePath).toBe(result.cwd)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('uses a short session id when name is omitted', () => {
    const cwd = tempDir('ravenclaw-swt-short-')
    initWorktreeTestRepo(cwd)
    const sessionId = nextSession()
    const result = enterSessionWorktree(sessionId, cwd)
    expect(result.ok).toBe(true)
    const mapped = getSessionWorktree(sessionId)
    expect(mapped?.name.length).toBeGreaterThan(0)
    expect(mapped?.name.length).toBeLessThanOrEqual(8)
    expect(result.cwd).toBe(join(cwd, '.ravenclaw', 'worktrees', mapped?.name ?? ''))
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('refuses a second enter for the same session', () => {
    const cwd = tempDir('ravenclaw-swt-dup-')
    initWorktreeTestRepo(cwd)
    const sessionId = nextSession()
    expect(enterSessionWorktree(sessionId, cwd, 'a').ok).toBe(true)
    const again = enterSessionWorktree(sessionId, cwd, 'b')
    expect(again.ok).toBe(false)
    expect(again.error).toMatch(/already/)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('fails when parent is not a git repo', () => {
    const cwd = tempDir('ravenclaw-swt-nongit-')
    const sessionId = nextSession()
    const result = enterSessionWorktree(sessionId, cwd, 'iso')
    expect(result.ok).toBe(false)
    expect(result.cwd).toBe(cwd)
    expect(getSessionWorktree(sessionId)).toBeUndefined()
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('keep restores original cwd and leaves the worktree', () => {
    const cwd = tempDir('ravenclaw-swt-keep-')
    initWorktreeTestRepo(cwd)
    const sessionId = nextSession()
    const entered = enterSessionWorktree(sessionId, cwd, 'kept')
    expect(entered.ok).toBe(true)
    const exited = exitSessionWorktree(sessionId, 'keep')
    expect(exited.ok).toBe(true)
    expect(exited.cwd).toBe(cwd)
    expect(getSessionWorktree(sessionId)).toBeUndefined()
    expect(existsSync(entered.cwd)).toBe(true)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('remove deletes a clean worktree', () => {
    const cwd = tempDir('ravenclaw-swt-rm-')
    initWorktreeTestRepo(cwd)
    const sessionId = nextSession()
    const entered = enterSessionWorktree(sessionId, cwd, 'gone')
    expect(entered.ok).toBe(true)
    const exited = exitSessionWorktree(sessionId, 'remove')
    expect(exited.ok).toBe(true)
    expect(exited.cwd).toBe(cwd)
    expect(existsSync(entered.cwd)).toBe(false)
    expect(getSessionWorktree(sessionId)).toBeUndefined()
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('remove of a dirty worktree fails without discard', () => {
    const cwd = tempDir('ravenclaw-swt-dirty-')
    initWorktreeTestRepo(cwd)
    const sessionId = nextSession()
    const entered = enterSessionWorktree(sessionId, cwd, 'dirty')
    expect(entered.ok).toBe(true)
    writeFileSync(join(entered.cwd, 'scratch.txt'), 'x\n')
    const blocked = exitSessionWorktree(sessionId, 'remove')
    expect(blocked.ok).toBe(false)
    expect(blocked.error?.toLowerCase()).toMatch(/discard|uncommitted|dirty/)
    expect(getSessionWorktree(sessionId)?.worktreePath).toBe(entered.cwd)
    expect(existsSync(entered.cwd)).toBe(true)

    const forced = exitSessionWorktree(sessionId, 'remove', true)
    expect(forced.ok).toBe(true)
    expect(existsSync(entered.cwd)).toBe(false)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('remove refuses commits only the shadow branch holds, names them, and discard removes', () => {
    const { cwd, sessionId, worktree, shadow } = enterRepo()
    commit(worktree, 'first change')
    const head = commit(worktree, 'second change')
    const blocked = exitSessionWorktree(sessionId, 'remove')
    expect(blocked.ok).toBe(false)
    expect(blocked.cwd).toBe(worktree)
    expect(blocked.error).toContain('2 commits')
    expect(blocked.error).toContain(`${head.slice(0, 7)}`)
    expect(blocked.error).toContain('first change')
    expect(blocked.error).toContain('second change')
    expect(blocked.error).toContain('discard_changes')
    expect(existsSync(worktree)).toBe(true)
    expect(run(cwd, 'rev-parse', shadow)).toBe(head)
    expect(getSessionWorktree(sessionId)).toBeDefined()

    expect(exitSessionWorktree(sessionId, 'remove', true).ok).toBe(true)
    expect(existsSync(worktree)).toBe(false)
    expect(run(cwd, 'branch', '--list', shadow)).toBe('')
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('remove proceeds once the commits are merged into the base branch', () => {
    const { cwd, sessionId, worktree, shadow } = enterRepo()
    commit(worktree, 'merged change')
    run(cwd, 'merge', '--ff-only', shadow)
    expect(exitSessionWorktree(sessionId, 'remove').ok).toBe(true)
    expect(existsSync(worktree)).toBe(false)
    expect(run(cwd, 'branch', '--list', shadow)).toBe('')
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('remove allows an amend or rebase whose result is merged', () => {
    const { cwd, sessionId, worktree, shadow } = enterRepo()
    commit(worktree, 'draft one')
    commit(worktree, 'draft two')
    run(worktree, ...worktreeTestCommitArgs('--amend', '--allow-empty', '-m', 'final two'))
    commit(cwd, 'base moved')
    const base = run(cwd, 'rev-parse', 'HEAD')
    run(worktree, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false', 'rebase', '-q', base)
    run(cwd, 'merge', '--ff-only', shadow)
    const exited = exitSessionWorktree(sessionId, 'remove')
    expect(exited).toMatchObject({ ok: true, cwd })
    expect(exited.saved?.length).toBeGreaterThan(0)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  // Each case leaves one commit behind, with the current tip held elsewhere.
  const leftovers: Array<[string, (worktree: string, cwd: string, shadow: string) => void]> = [
    ['a detached HEAD', (worktree, _cwd, shadow) => {
      run(worktree, 'checkout', '-q', '--detach')
      commit(worktree, 'left')
      run(worktree, 'checkout', '-q', shadow)
    }],
    ['a hard reset, as /rewind does', (worktree) => {
      commit(worktree, 'left')
      run(worktree, 'reset', '-q', '--hard', 'HEAD~1')
    }],
    ['an orphan checkout', (worktree) => {
      run(worktree, 'checkout', '-q', '--detach')
      commit(worktree, 'left')
      run(worktree, 'checkout', '-q', '--orphan', 'pages')
      commit(worktree, 'pages')
    }],
    ['a rebase of another branch', (worktree, cwd) => {
      run(cwd, 'branch', 'feature')
      run(worktree, 'checkout', '-q', '--detach')
      commit(worktree, 'left')
      run(worktree, 'rebase', '-q', run(cwd, 'rev-parse', 'HEAD'), 'feature')
    }],
    ['a reset after the branch was moved from outside', (worktree, cwd, shadow) => {
      const base = run(worktree, 'rev-parse', 'HEAD')
      const moved = run(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
        'commit-tree', '-p', base, '-m', 'left', 'HEAD^{tree}')
      run(cwd, 'update-ref', `refs/heads/${shadow}`, moved)
      run(worktree, 'reset', '-q', '--hard', base)
    }],
    ['a merged squash', (worktree, cwd, shadow) => {
      commit(worktree, 'left')
      run(worktree, 'reset', '-q', '--soft', 'HEAD~1')
      commit(worktree, 'squashed')
      run(cwd, 'merge', '-q', '--ff-only', shadow)
    }],
  ]
  for (const [name, leave] of leftovers) {
    test(`remove saves and names commits left by ${name}`, () => {
      const { cwd, sessionId, worktree, shadow } = enterRepo()
      leave(worktree, cwd, shadow)
      const ref = `refs/raven/saved/${sessionId}/1`
      expect(exitSessionWorktree(sessionId, 'remove')).toEqual({ ok: true, cwd, saved: [ref] })
      expect(existsSync(worktree)).toBe(false)
      expect(run(cwd, 'log', '-1', '--format=%s', ref)).toBe('left')
    }, GIT_WORKTREE_TEST_TIMEOUT_MS)
  }

  const awayFromShadow: Array<[string, string[]]> = [
    ['another branch', ['-b', 'other', 'HEAD~1']],
    ['a detached commit', ['--detach', 'HEAD~1']],
  ]
  for (const [name, checkout] of awayFromShadow) {
    test(`remove refuses commits only the shadow branch holds while on ${name}`, () => {
      const { cwd, sessionId, worktree, shadow } = enterRepo()
      const head = commit(worktree, 'on shadow')
      run(worktree, 'checkout', '-q', ...checkout)
      const blocked = exitSessionWorktree(sessionId, 'remove')
      expect(blocked.ok).toBe(false)
      expect(blocked.error).toContain('1 commit ')
      expect(blocked.error).toContain('on shadow')
      expect(blocked.error).toContain(`git branch <name> ${head.slice(0, 12)}`)
      expect(run(cwd, 'rev-parse', shadow)).toBe(head)
      expect(run(cwd, 'for-each-ref', 'refs/raven')).toBe('')
      expect(exitSessionWorktree(sessionId, 'remove', true)).toEqual({ ok: true, cwd })
      expect(run(cwd, 'branch', '--list', shadow)).toBe('')
    }, GIT_WORKTREE_TEST_TIMEOUT_MS)
  }

  test('remove names both the shadow commits and the detached tip', () => {
    const { sessionId, worktree } = enterRepo()
    const shadowTip = commit(worktree, 'on shadow')
    run(worktree, 'checkout', '-q', '--detach', 'HEAD~1')
    const detachedTip = commit(worktree, 'on detached')
    const blocked = exitSessionWorktree(sessionId, 'remove')
    // One command per tip: `git branch` takes one start point.
    for (const sha of [shadowTip, detachedTip]) expect(blocked.error).toMatch(new RegExp(`git branch <name-[12]> ${sha.slice(0, 12)}(?! /)`))
    expect(blocked.error).toContain('2 commits')
    expect(blocked.error).toContain('on shadow')
    expect(blocked.error).toContain('on detached')
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('discard saves nothing', () => {
    const { cwd, sessionId, worktree } = enterRepo()
    commit(worktree, 'left')
    run(worktree, 'reset', '-q', '--hard', 'HEAD~1')
    expect(exitSessionWorktree(sessionId, 'remove', true)).toEqual({ ok: true, cwd })
    expect(run(cwd, 'for-each-ref', 'refs/raven')).toBe('')
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('remove refuses while another worktree is nested inside, even with discard if that one has work', () => {
    const cwd = tempDir('ravenclaw-swt-nested-')
    initWorktreeTestRepo(cwd)
    writeFileSync(join(cwd, '.gitignore'), '.ravenclaw\n')
    run(cwd, 'add', '.gitignore')
    commit(cwd, 'ignore')
    const sessionId = nextSession()
    const outer = enterSessionWorktree(sessionId, cwd, 'outer').cwd
    commit(outer, 'session work')
    const inner = join(outer, '.ravenclaw', 'worktrees', 'inner')
    run(outer, 'worktree', 'add', '-q', '--detach', inner)
    writeFileSync(join(inner, 'scratch.txt'), 'x\n')

    const refuse = (discard?: boolean) => {
      const blocked = exitSessionWorktree(sessionId, 'remove', discard)
      expect(blocked.ok).toBe(false)
      expect(blocked.error).toContain(join('worktrees', 'inner'))
      expect(existsSync(inner)).toBe(true)
    }
    refuse()
    refuse(true)
    rmSync(join(inner, 'scratch.txt'))
    refuse()
    commit(inner, 'inner work')
    refuse(true)
    run(inner, 'branch', 'inner-kept')
    expect(exitSessionWorktree(sessionId, 'remove', true)).toEqual({ ok: true, cwd })
    expect(existsSync(outer)).toBe(false)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('discard ignores a nested worktree that only holds the session commits', () => {
    const { cwd, sessionId, worktree } = enterRepo()
    commit(worktree, 'session work')
    run(worktree, 'worktree', 'add', '-q', '--detach', join(worktree, 'inner'))
    expect(exitSessionWorktree(sessionId, 'remove', true)).toEqual({ ok: true, cwd })
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('remove refuses when the commit check fails', () => {
    const { sessionId, worktree } = enterRepo()
    rmSync(run(worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'logs/HEAD'))
    const blocked = exitSessionWorktree(sessionId, 'remove')
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('could not check')
    expect(existsSync(worktree)).toBe(true)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('remove refuses jobAutoCommit commits', () => {
    const entry = enterRepo()
    const { sessionId, worktree } = entry
    writeFileSync(join(worktree, 'auto.txt'), 'x\n')
    run(worktree, 'config', 'user.email', 'test@example.com')
    run(worktree, 'config', 'user.name', 'Test')
    run(worktree, 'config', 'commit.gpgsign', 'false')
    expect(entry.job && maybeCommitJob({ job: entry.job, turnId: 'turn_auto' }).committed).toBe(true)
    const blocked = exitSessionWorktree(sessionId, 'remove')
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('1 commit ')
    expect(existsSync(worktree)).toBe(true)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)
})
