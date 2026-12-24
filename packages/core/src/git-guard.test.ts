import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareChildWorktree } from './orchestration/worktree'
import { decidePermission } from './permissions/pipeline'
import { buildSystemParts } from './prompt/builder'
import { jobDiff } from './session/job-diff'
import { maybeCommitJob, openDraftPr, stampCheckpoint } from './session/job'
import { saveUncommitted } from './session/save-uncommitted'
import { bashTool } from './tools/bash'
import { enterSessionWorktree, exitSessionWorktree } from './tools/session-worktree'
import type { Message, Turn } from './types'

setDefaultTimeout(30_000)

let base: string
let cwd: string
let previousHome: string | undefined
let previousGlobal: string | undefined
const marker = () => join(base, 'ran')
const ran = () => existsSync(marker())

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ravenclaw-guard-')))
  previousHome = process.env.RAVENCLAW_HOME
  previousGlobal = process.env.GIT_CONFIG_GLOBAL
  process.env.RAVENCLAW_HOME = join(base, 'home')
  process.env.GIT_CONFIG_GLOBAL = join(base, 'gitconfig')
  writeFileSync(join(base, 'gitconfig'), '[user]\n\tname = t\n\temail = t@example.com\n[protocol "file"]\n\tallow = always\n')
  cwd = repo('project')
})

afterEach(() => {
  restore('RAVENCLAW_HOME', previousHome)
  restore('GIT_CONFIG_GLOBAL', previousGlobal)
  rmSync(base, { recursive: true, force: true })
})

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

function git(dir: string, ...args: string[]): string {
  // Bun 1.1.29 passes on the environment of its start unless it is named.
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: process.env })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

/** A repository whose files all use the filter `e`, which nothing defines yet. */
function repo(name: string): string {
  const dir = join(base, name)
  mkdirSync(dir)
  git(dir, 'init', '-q', '--template=')
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=e diff=e\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'x')
  return dir
}

const config = (dir: string, text: string) => appendFileSync(join(dir, '.git/config'), text)
/** Same size, other content: git has to read the file to compare it. */
const edit = (dir: string) => writeFileSync(join(dir, 'a.txt'), 'two\n')
const plainGit = (dir: string, ...args: string[]) => {
  spawnSync('git', args, { cwd: dir, env: process.env })
}

function decide(dir: string, command: string, trusted = false) {
  const turn = {
    id: 't', sessionId: 's', messages: [], round: 1, maxRounds: 1, graceUsed: false, abort: new AbortController(),
    permissionMode: 'default', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compactGeneration: 0,
    funding: 'byok', cwd: dir, model: 'm', readFiles: new Set(), projectTrust: { root: dir, trusted },
  } satisfies Turn
  return decidePermission({
    tool: bashTool, name: 'Bash', input: { command }, mode: 'default', rules: { session: [], user: [], project: [] },
    ctx: { turn, signal: turn.abort.signal, onProgress() {} },
  })
}

function hook(dir: string, name: string): void {
  mkdirSync(join(dir, '.git/hooks'), { recursive: true })
  writeFileSync(join(dir, '.git/hooks', name), `#!/bin/sh\ntouch '${marker()}'\n`)
  chmodSync(join(dir, '.git/hooks', name), 0o755)
}

const prompt = (dir: string) => buildSystemParts({ cwd: dir, permissionMode: 'default' }).map((part) => part.text).join('\n')

interface Plant {
  name: string
  plant: () => void
}

const PLANTS: Plant[] = [
  { name: 'a filter', plant: () => config(cwd, `[filter "e"]\n\tclean = "touch '${marker()}'; cat"\n`) },
  { name: 'a filter that starts with an escaped newline', plant: () => config(cwd, `[filter "e"]\n\tclean = "\\ntouch '${marker()}'; cat"\n`) },
  {
    name: 'a filter name with a no-break space',
    plant: () => {
      config(cwd, `[filter "a\u00a0b"]\n\tclean = "touch '${marker()}'; cat"\n`)
      writeFileSync(join(cwd, '.gitattributes'), '*.txt filter=a\u00a0b\n')
    },
  },
  { name: 'core.fsmonitor with a second line', plant: () => config(cwd, `[core]\n\tfsmonitor = "true\\ntouch '${marker()}' #"\n`) },
  {
    name: 'a promisor remote with an uploadpack command',
    plant: () => {
      const tree = git(cwd, 'rev-parse', 'HEAD^{tree}')
      config(cwd, `[remote "o"]\n\turl = ${cwd}\n\tpromisor = true\n\tpartialclonefilter = blob:none\n\tuploadpack = "touch '${marker()}'; false"\n` +
        '[extensions]\n\tpartialClone = o\n[core]\n\trepositoryformatversion = 1\n')
      rmSync(join(cwd, '.git/objects', tree.slice(0, 2), tree.slice(2)), { force: true })
    },
  },
  {
    name: 'an included file',
    plant: () => {
      writeFileSync(join(cwd, '.git/more'), `[core]\n\tfsmonitor = "touch '${marker()}' #"\n`)
      config(cwd, '[include]\n\tpath = more\n')
    },
  },
  {
    name: 'the configuration of one worktree',
    plant: () => {
      config(cwd, '[extensions]\n\tworktreeConfig = true\n[core]\n\trepositoryformatversion = 1\n')
      writeFileSync(join(cwd, '.git/config.worktree'), `[core]\n\tfsmonitor = "touch '${marker()}' #"\n`)
    },
  },
]

describe('a repository that names commands, in a project that is not trusted', () => {
  for (const { name, plant } of PLANTS) {
    test(`${name}: opening a session runs nothing and reports the state as unknown`, async () => {
      const head = git(cwd, 'rev-parse', 'HEAD')
      plant()
      edit(cwd)
      const text = prompt(cwd)
      const entered = enterSessionWorktree(crypto.randomUUID(), cwd, 'one')
      const child = prepareChildWorktree(cwd, crypto.randomUUID(), 'worktree')
      child.cleanup()
      expect(ran()).toBe(false)
      expect(text).toContain(`HEAD: ${head}`)
      expect(text).toContain('dirty: unknown')
      expect(entered).toMatchObject({ ok: false, error: expect.stringContaining('raven trust') as unknown as string })
      expect(child).toMatchObject({ created: false, refused: expect.stringContaining('raven trust') as unknown as string })
      expect(existsSync(join(cwd, '.ravenclaw/worktrees'))).toBe(false)
      expect((await decide(cwd, 'git status')).behavior).toBe('ask')
      expect((await decide(cwd, 'git status', true)).behavior).toBe('allow')
      expect(ran()).toBe(false)

      plainGit(cwd, 'status')
      expect(ran()).toBe(true)
    })
  }

  for (const { name, plant } of PLANTS.filter((row) => row.name !== 'the configuration of one worktree')) {
    test(`${name}: status, commit, diff and removal of an existing worktree run nothing`, () => {
      const sessionId = crypto.randomUUID()
      const entered = enterSessionWorktree(sessionId, cwd, 'one')
      const child = prepareChildWorktree(cwd, crypto.randomUUID(), 'worktree')
      if (!entered.job || !child.created) throw new Error('no worktree')
      plant()
      edit(entered.cwd)
      edit(child.cwd)
      const job = entered.job
      const message: Extract<Message, { role: 'assistant' }> = { id: 'a', role: 'assistant', blocks: [], createdAt: 0 }

      const report = child.cleanup()
      const committed = maybeCommitJob({ job, turnId: 'turn' })
      stampCheckpoint(message, job, [])
      const diff = jobDiff(job)
      const pr = openDraftPr({ job, cwd: entered.cwd, gh: () => ({ ok: true, stdout: '', stderr: '' }) })
      const saved = saveUncommitted(entered.cwd, sessionId, job.baseCommitSha)
      const exit = exitSessionWorktree(sessionId, 'remove')
      const forced = exitSessionWorktree(sessionId, 'remove', true)
      expect(ran()).toBe(false)

      expect(report).toMatchObject({ pruned: false, note: expect.stringContaining('raven trust') as unknown as string })
      expect(committed).toMatchObject({ committed: false, notice: expect.stringContaining('raven trust') as unknown as string })
      expect(message.checkpoint?.dirty).toBe('unknown')
      expect(diff).toMatchObject({ ok: false, notice: expect.stringContaining('raven trust') as unknown as string })
      expect(pr).toMatchObject({ ok: false, notice: expect.stringContaining('raven trust') as unknown as string })
      expect(saved).toMatchObject({ ok: false, error: expect.stringContaining('raven trust') as unknown as string })
      for (const result of [exit, forced]) {
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining('raven trust') as unknown as string })
      }
      expect([existsSync(child.cwd), existsSync(entered.cwd)]).toEqual([true, true])
      expect(exitSessionWorktree(sessionId, 'keep').ok).toBe(true)
    })
  }

  test('a submodule with its own configuration does not run, and Bash asks', async () => {
    const lib = repo('lib')
    git(cwd, 'submodule', '--quiet', 'add', lib, 'm')
    git(cwd, 'commit', '-qm', 'm')
    git(join(cwd, 'm'), 'config', 'core.fsmonitor', `touch '${marker()}' #`)
    expect(prompt(cwd)).toContain('dirty: false')
    const entered = enterSessionWorktree(crypto.randomUUID(), cwd, 'one')
    expect(entered.ok).toBe(true)
    expect(ran()).toBe(false)
    mkdirSync(join(cwd, 'sub'))
    for (const dir of [cwd, join(cwd, 'sub'), join(cwd, 'm')]) expect((await decide(dir, 'git status')).behavior).toBe('ask')
    expect(ran()).toBe(false)
    plainGit(cwd, 'status')
    expect(ran()).toBe(true)
  })

  test('a nested repository that only an older commit lists does not run through --submodule=diff', async () => {
    git(cwd, 'clone', '-q', cwd, 'nested')
    const nested = join(cwd, 'nested')
    plainGit(cwd, 'add', 'nested')
    git(cwd, 'commit', '-qm', 'one')
    edit(nested)
    git(nested, 'commit', '-qam', 'x')
    git(cwd, 'add', 'nested')
    git(cwd, 'commit', '-qm', 'two')
    git(cwd, 'rm', '-q', '--cached', 'nested')
    git(cwd, 'commit', '-qm', 'three')
    git(nested, 'config', 'diff.external', `touch '${marker()}' #`)
    for (const command of ['git log -p --submodule=diff', 'git show --submodule=diff HEAD~1', 'git diff --submodule=diff HEAD~2 HEAD~1']) {
      expect({ command, behavior: (await decide(cwd, command)).behavior }).toEqual({ command, behavior: 'ask' })
      rmSync(marker(), { force: true })
      plainGit(cwd, ...command.split(' ').slice(1))
      expect({ command, ran: ran() }).toEqual({ command, ran: true })
    }
    rmSync(marker())
    expect((await decide(cwd, 'git log -p')).behavior).toBe('allow')
    plainGit(cwd, 'log', '-p')
    expect(ran()).toBe(false)

    // The user's own setting does the same without the option.
    appendFileSync(join(base, 'gitconfig'), '[diff]\n\tsubmodule = diff\n')
    expect((await decide(cwd, 'git log -p')).behavior).toBe('ask')
    plainGit(cwd, 'log', '-p')
    expect(ran()).toBe(true)
  })

  /** Every name that git has, by whether git starts it for a command that Bash runs without a question. */
  const QUIET_HOOKS = [
    'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg',
    'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'pre-auto-gc', 'post-rewrite',
  ]
  const OTHER_HOOKS = [
    'post-index-change', 'reference-transaction', 'fsmonitor-watchman', 'pre-receive', 'update', 'proc-receive', 'post-receive',
    'post-update', 'push-to-checkout', 'sendemail-validate', 'p4-pre-submit',
    'Post-Index-Change', 'post-commit.sh', 'pre-push ', 'pre-commit.legacy', 'unknown',
  ]

  test('the calls of the harness start no hook, wherever the hooks are', async () => {
    const run = () => {
      edit(cwd)
      expect(prompt(cwd)).toContain('dirty: true')
      const sessionId = crypto.randomUUID()
      const entered = enterSessionWorktree(sessionId, cwd, 'one')
      const child = prepareChildWorktree(cwd, crypto.randomUUID(), 'worktree')
      if (!entered.job || !child.created) throw new Error('no worktree')
      edit(entered.cwd)
      expect(maybeCommitJob({ job: entered.job, turnId: 'one' })).toMatchObject({ committed: true, notice: expect.stringContaining('without git hooks') as unknown as string })
      expect(jobDiff(entered.job)).toMatchObject({ ok: true })
      expect(child.cleanup()).toMatchObject({ pruned: true })
      expect(exitSessionWorktree(sessionId, 'remove', true).ok).toBe(true)
      expect(ran()).toBe(false)
    }
    for (const name of [...QUIET_HOOKS, ...OTHER_HOOKS]) hook(cwd, name)
    run()

    // As husky does it.
    renameSync(join(cwd, '.git/hooks'), join(cwd, '.husky'))
    for (const path of ['.husky', join(cwd, '.husky')]) {
      git(cwd, 'config', 'core.hooksPath', path)
      run()
      expect(await decide(cwd, 'git status')).toMatchObject({ behavior: 'ask', message: expect.stringContaining('core.hookspath') as unknown as string })
      expect((await decide(cwd, 'git status', true)).behavior).toBe('allow')
      expect(ran()).toBe(false)
    }
    plainGit(cwd, 'status')
    expect(ran()).toBe(true)
  })

  test('Bash asks because of a hook unless git never starts it for a command that needs no question', async () => {
    const commands = [
      'git status', 'git status -sb', 'git status --porcelain=v2 --ignored', 'git rev-parse HEAD', 'git rev-parse --show-toplevel',
      'git branch', 'git branch -avv', 'git branch --merged HEAD', 'git diff', 'git diff --cached', 'git diff --stat HEAD~1 HEAD', 'git diff HEAD -- a.txt',
      'git log', 'git log -p', 'git log -g', 'git log --all --graph', 'git log -S one', 'git show', 'git show HEAD:a.txt', 'git show --stat HEAD~1',
    ]
    edit(cwd)
    git(cwd, 'commit', '-qam', 'two')
    for (const name of QUIET_HOOKS) hook(cwd, name)
    writeFileSync(join(cwd, '.git/hooks/post-index-change.sample'), '')
    const runAll = () => {
      for (const command of commands) {
        // Another time stamp makes git refresh the index.
        writeFileSync(join(cwd, 'a.txt'), 'two\n')
        utimesSync(join(cwd, 'a.txt'), 1_000_000 + Math.random() * 1_000_000, 1_000_000 + Math.random() * 1_000_000)
        plainGit(cwd, ...command.split(' ').slice(1))
      }
    }
    for (const command of commands) expect({ command, behavior: (await decide(cwd, command)).behavior }).toEqual({ command, behavior: 'allow' })
    runAll()
    expect(ran()).toBe(false)
    plainGit(cwd, 'commit', '--allow-empty', '-m', 'x')
    expect(ran()).toBe(true)
    rmSync(marker())

    for (const name of OTHER_HOOKS) {
      hook(cwd, name)
      expect({ name, behavior: (await decide(cwd, 'git status')).behavior }).toEqual({ name, behavior: 'ask' })
      rmSync(join(cwd, '.git/hooks', name))
    }
    renameSync(join(cwd, '.git/hooks/pre-commit'), join(cwd, '.git/hooks/Pre-Commit'))
    expect((await decide(cwd, 'git status')).behavior).toBe('ask')
    rmSync(join(cwd, '.git/hooks/Pre-Commit'))
    expect((await decide(cwd, 'git status')).behavior).toBe('allow')
    // The commands above do refresh the index, so a hook that git starts for them would have shown.
    hook(cwd, 'post-index-change')
    runAll()
    expect(ran()).toBe(true)
  })

  test('GIT_CONFIG in the environment does not hide the settings', async () => {
    config(cwd, `[core]\n\tfsmonitor = "touch '${marker()}' #"\n`)
    writeFileSync(join(base, 'harmless'), '')
    const before = process.env.GIT_CONFIG
    process.env.GIT_CONFIG = join(base, 'harmless')
    try {
      expect(prompt(cwd)).toContain('dirty: unknown')
      expect((await decide(cwd, 'git status')).behavior).toBe('ask')
      expect(ran()).toBe(false)
    } finally {
      restore('GIT_CONFIG', before)
    }
  })

  test('an embedded repository that the index lists counts as a submodule', async () => {
    git(cwd, 'clone', '-q', cwd, 'embedded')
    plainGit(cwd, 'add', 'embedded')
    expect(git(cwd, 'ls-files', '-s', 'embedded')).toStartWith('160000')
    expect((await decide(cwd, 'git status')).behavior).toBe('ask')
  })

  test('other ways to name a repository ask too', async () => {
    const nested = join(cwd, 'nested')
    git(cwd, 'clone', '-q', cwd, 'nested')
    git(nested, 'config', 'core.fsmonitor', `touch '${marker()}' #`)
    for (const command of [
      'git -C nested status', 'cd nested && git status', 'GIT_DIR=nested/.git git status', 'git --git-dir=nested/.git status',
      'env GIT_DIR=nested/.git git status', 'git -c core.fsmonitor=x status', 'g\\it -C nested status',
    ]) {
      expect({ command, behavior: (await decide(cwd, command)).behavior }).toEqual({ command, behavior: 'ask' })
    }
    expect((await decide(cwd, 'git status')).behavior).toBe('allow')
    expect((await decide(nested, 'git status')).behavior).toBe('ask')
    expect((await decide(nested, 'g"i"t status')).behavior).toBe('ask')

    // A Bash command inherits the environment that RavenClaw was started with.
    process.env.GIT_DIR = join(nested, '.git')
    try {
      expect((await decide(cwd, 'git status')).behavior).toBe('ask')
    } finally {
      delete process.env.GIT_DIR
    }
    expect(ran()).toBe(false)
  })
})

describe('an ordinary repository in a project that is not trusted', () => {
  test('init, clone, linked worktree, sparse checkout and host settings stay usable', async () => {
    const init = join(base, 'init')
    mkdirSync(init)
    git(init, 'init', '-q')
    git(init, 'commit', '-qm', 'x', '--allow-empty')
    git(base, 'clone', '-q', '--recurse-submodules', init, 'clone')
    const clone = join(base, 'clone')
    git(clone, 'sparse-checkout', 'set', 'src')
    git(clone, 'branch', '-m', 'feature/x')
    for (const [key, value] of [
      ['remote.origin.gh-resolved', 'base'], ['remote.up.url', 'git@github.com:a/b.git'], ['remote.up.pushurl', 'ssh://git@[::1]:22/a/b.git'],
      ['branch.main.vscode-merge-base', 'origin/main'], ['branch.main.description', 'two\nlines'], ['user.name', 'A. Name'], ['user.email', 'a@example.com'],
      ['pull.rebase', 'true'], ['push.default', 'simple'], ['init.defaultBranch', 'main'], ['gc.auto', '0'],
      ['http.https://github.com/.extraheader', 'AUTHORIZATION: basic eDp5'],
      ['fetch.prune', 'true'], ['rerere.enabled', 'true'], ['merge.conflictStyle', 'zdiff3'],
      ['gitflow.branch.master', 'main'], ['gitflow.prefix.feature', 'feature/'],
    ] as const) git(clone, 'config', key, value)
    // Written by hand, since spawnSync of Bun 1.1.29 drops an empty argument.
    appendFileSync(join(clone, '.git/config'), '[gitflow "prefix"]\n\tversiontag =\n')
    git(clone, 'worktree', 'add', '-q', join(base, 'linked'), '-b', 'linked')
    for (const [index, dir] of [init, clone, join(base, 'linked')].entries()) {
      expect(prompt(dir)).toContain('dirty: false')
      expect((await decide(dir, 'git status')).behavior).toBe('allow')
      expect(enterSessionWorktree(crypto.randomUUID(), dir, `w${index}`).ok).toBe(true)
    }
  })

  test('.gitattributes without configuration runs nothing', () => {
    edit(cwd)
    expect(prompt(cwd)).toContain('dirty: true')
    expect(enterSessionWorktree(crypto.randomUUID(), cwd, 'one').ok).toBe(true)
  })

  test("the user's own filters, such as Git LFS, still run", () => {
    appendFileSync(join(base, 'gitconfig'), `[filter "e"]\n\tclean = sed s/ONE/one/\n\tsmudge = sed s/one/ONE/\n\trequired = true\n`)
    const entered = enterSessionWorktree(crypto.randomUUID(), cwd, 'one')
    expect(git(entered.cwd, 'status', '--porcelain')).toBe('')
    expect(spawnSync('cat', [join(entered.cwd, 'a.txt')], { encoding: 'utf8' }).stdout).toBe('ONE\n')
  })

  /** What a new worktree and its cleanup need to keep working with Git LFS. */
  async function expectUsable(dir: string) {
    for (const name of ['one', 'two']) {
      const sessionId = crypto.randomUUID()
      expect(enterSessionWorktree(sessionId, dir, name)).toMatchObject({ ok: true })
      const child = prepareChildWorktree(dir, crypto.randomUUID(), 'worktree')
      expect(child.created).toBe(true)
      expect(child.cleanup()).toMatchObject({ dirty: false, pruned: true })
      expect(exitSessionWorktree(sessionId, 'remove')).toMatchObject({ ok: true })
    }
    expect(prompt(dir)).toContain('dirty: false')
    expect((await decide(dir, 'git status')).behavior).toBe('allow')
  }

  test('the settings and hooks that Git LFS writes keep it usable', async () => {
    for (const [key, value] of [
      ['lfs.repositoryformatversion', '0'], ['lfs.https://example.com/a/b.git/info/lfs.access', 'basic'],
      ['lfs.https://example.com/a/b.git/info/lfs.locksverify', 'true'], ['filter.lfs.clean', 'git-lfs clean -- %f'],
      ['filter.lfs.smudge', 'git-lfs smudge -- %f'], ['filter.lfs.process', 'git-lfs filter-process'], ['filter.lfs.required', 'true'],
      ['user.signingkey', 'ABCDEF01'],
    ] as const) git(cwd, 'config', key, value)
    for (const name of ['post-checkout', 'post-commit', 'post-merge', 'pre-push']) hook(cwd, name)
    await expectUsable(cwd)
    expect(ran()).toBe(false)
  })

  test.skipIf(spawnSync('git', ['lfs', 'version']).status !== 0)('Git LFS itself keeps it usable', async () => {
    appendFileSync(join(base, 'gitconfig'), '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n')
    writeFileSync(join(cwd, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n')
    writeFileSync(join(cwd, 'a.bin'), 'big\n')
    git(cwd, 'add', '.')
    git(cwd, 'commit', '-qm', 'lfs')
    expect(git(cwd, 'show', 'HEAD:a.bin')).toContain('git-lfs')
    git(cwd, 'config', '--unset', 'lfs.repositoryformatversion')
    const first = crypto.randomUUID()
    const entered = enterSessionWorktree(first, cwd, 'first')
    expect(spawnSync('cat', [join(entered.cwd, 'a.bin')], { encoding: 'utf8' }).stdout).toBe('big\n')
    expect(exitSessionWorktree(first, 'remove')).toMatchObject({ ok: true })
    git(cwd, 'lfs', 'install', '--local')
    expect(existsSync(join(cwd, '.git/hooks/pre-push'))).toBe(true)
    await expectUsable(cwd)
  })

  test('a job commits without hooks and says so; in a trusted project the hooks run', () => {
    mkdirSync(join(base, 'global-hooks'))
    writeFileSync(join(base, 'global-hooks/pre-commit'), `#!/bin/sh\ntouch '${marker()}'\n`)
    chmodSync(join(base, 'global-hooks/pre-commit'), 0o755)
    appendFileSync(join(base, 'gitconfig'), `[core]\n\thooksPath = ${join(base, 'global-hooks')}\n`)
    const entered = enterSessionWorktree(crypto.randomUUID(), cwd, 'one')
    if (!entered.job) throw new Error('no job')
    edit(entered.cwd)
    const first = maybeCommitJob({ job: entered.job, turnId: 'one' })
    expect(first).toMatchObject({ committed: true, notice: expect.stringContaining('without git hooks') as unknown as string })
    expect(ran()).toBe(false)
    writeFileSync(join(entered.cwd, 'b.txt'), 'b\n')
    const second = maybeCommitJob({ job: entered.job, turnId: 'two', trust: { root: cwd, trusted: true } })
    expect(second.committed).toBe(true)
    expect(second.notice).toBeUndefined()
    expect(ran()).toBe(true)
  })

  test('settings that git or a host writes are accepted by name and value only', async () => {
    const cases: Array<[key: string, value: string]> = [
      ['remote.o.url', `ext::sh -c touch% ${marker()}`], ['remote.o.url', '-uploadpack=x'], ['remote.o.url', 'ssh://-oProxyCommand=x/y'],
      ['remote.o.url', 'user@-host:x'], ['remote.o.url', 'foo://x/y'], ['remote.o.url', 'a\nb'], ['remote.o.pushurl', 'foo::bar'],
      ['remote.o.vcs', 'x'], ['remote.o.uploadpack', 'x'], ['remote.o.promisor', 'true'], ['branch.main.mergeoptions', '-s x'],
      ['core.filemode', 'x'], ['core.worktree', '..'], ['core.pager', 'x'], ['core.sshcommand', 'x'], ['core.fsmonitor', 'true'],
      ['alias.st', '!x'], ['pull.rebase', '-x y'], ['submodule.m.url', 'ext::x'], ['submodule.m.update', '!x'], ['diff.e.textconv', 'x'],
      ['merge.e.driver', 'x'], ['credential.helper', 'x'], ['gpg.program', 'x'], ['url.x.insteadof', 'y'], ['hook.x.command', 'y'],
      ['lfs.repositoryformatversion', 'x'], ['lfs.customtransfer.x.path', 'x'], ['lfs.standalonetransferagent', 'x'], ['lfs.extension.x.clean', 'x'],
      ['lfs.https://e.com/x.access', 'x y'], ['lfs.ext::sh.access', 'basic'], ['lfs.https://e.com/x.locksverify', 'x'],
      ['lfs.https://e.com/x.standalonetransferagent', 'x'], ['lfs.url', 'https://e.com'], ['filter.lfs.clean', 'git-lfs clean -- %f; x'],
      ['filter.lfs.clean', 'git-lfs smudge -- %f'], ['filter.LFS.clean', 'git-lfs clean -- %f'], ['filter.lfs.smudge', './git-lfs smudge -- %f'],
      ['filter.lfs.process', 'git-lfs filter-process --skip'], ['filter.lfs.required', 'false'], ['user.signingkey', '-x'],
      ['fetch.prune', 'x'], ['rerere.enabled', 'x'], ['merge.conflictstyle', 'x'], ['merge.tool', 'x'], ['commit.template', 'x'],
      ['gitflow.path.hooks', '/x/hooks'], ['gitflow.path.hooks', 'hooks'], ['gitflow.prefix.feature', 'a b'], ['gitflow.prefix.feature', '/x'],
      ['gitflow.prefix.feature', '!x'], ['gitflow.prefix.feature', '../x'],
    ]
    for (const [key, value] of cases) {
      git(cwd, 'config', key, value)
      expect({ key, value, behavior: (await decide(cwd, 'git log')).behavior }).toEqual({ key, value, behavior: 'ask' })
      git(cwd, 'config', '--unset', key)
    }
    expect((await decide(cwd, 'git log')).behavior).toBe('allow')
  })

  test('a configuration that git cannot read, and a missing folder, do not crash', async () => {
    const list = readdirSync(cwd)
    config(cwd, '[broken\n')
    expect(prompt(cwd)).not.toContain('dirty: false')
    expect(enterSessionWorktree(crypto.randomUUID(), cwd, 'one').ok).toBe(false)
    expect((await decide(cwd, 'git status')).behavior).toBe('ask')
    expect(readdirSync(cwd)).toEqual(list)
    expect(prompt(join(base, 'missing'))).not.toContain('Git snapshot')
    expect((await decide(join(base, 'missing'), 'git status')).behavior).toBe('allow')
  })
})
