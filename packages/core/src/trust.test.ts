import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gitRefusal, unusualGitSetup } from './git-guard'
import { loadLifecycleHooks } from './hooks/lifecycle'
import { loadLspConfig } from './lsp/client'
import { prepareChildWorktree } from './orchestration/worktree'
import { loadFileHooks } from './permissions/load-hooks'
import { decidePermission } from './permissions/pipeline'
import { loadPermissionRules, persistAllowAlways } from './permissions/rules'
import { writesProtectedConfig } from './permissions/safety'
import { loadLocalPlugins } from './plugins/load'
import { buildSystemParts } from './prompt/builder'
import { createMemoryStore } from './session/memory-store'
import { bashTool } from './tools/bash'
import { lintWrittenFile } from './tools/lint'
import { enterSessionWorktree } from './tools/session-worktree'
import { projectRoot, readTrustStore, resolveProjectTrust, setProjectTrust, turnTrust } from './trust'
import { trustGatedFiles, untrustedProjectNotice } from './trust-notice'
import type { Turn } from './types'

let base: string
let home: string
const saved = process.env.RAVENCLAW_HOME

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'raven-trust-core-')))
  home = join(base, 'home')
  mkdirSync(home)
  process.env.RAVENCLAW_HOME = home
})

afterEach(() => {
  if (saved === undefined) delete process.env.RAVENCLAW_HOME
  else process.env.RAVENCLAW_HOME = saved
  rmSync(base, { recursive: true, force: true })
})

function dir(...parts: string[]): string {
  const path = join(base, ...parts)
  mkdirSync(path, { recursive: true })
  return path
}

function put(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
}

function git(cwd: string, ...args: string[]): string {
  const out = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' })
  if (out.status !== 0) throw new Error(out.stderr)
  return out.stdout.trim()
}

function repo(...parts: string[]): string {
  const path = dir(...parts)
  git(path, 'init', '-q')
  git(path, 'commit', '-q', '--allow-empty', '-m', 'x')
  return path
}

const trusted = (cwd: string) => resolveProjectTrust(cwd).trusted

describe('trust store', () => {
  test('stores real paths with mode 0600 and revokes them', () => {
    const project = dir('project')
    expect(trusted(project)).toBe(false)
    expect(setProjectTrust(projectRoot(project), true)).toBe(true)
    expect(setProjectTrust(projectRoot(project), true)).toBe(false)
    expect(trusted(project)).toBe(true)
    expect(statSync(join(home, 'trusted-projects.json')).mode & 0o777).toBe(0o600)
    expect(readdirSync(home)).toEqual(['trusted-projects.json'])
    expect(setProjectTrust(projectRoot(project), false)).toBe(true)
    expect(trusted(project)).toBe(false)
    expect(readTrustStore()).toEqual([])
  })

  test.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['null', 'null'],
    ['one bad entry', '{"projects":[{"path":"PROJECT","trustedAt":"x"},{"path":7}]}'],
    ['a relative path', '{"projects":[{"path":"PROJECT","trustedAt":"x"},{"path":".","trustedAt":"x"}]}'],
  ])('a damaged store (%s) trusts nothing and is not overwritten', (_name, text) => {
    const project = dir('project')
    const body = text.replace('PROJECT', project)
    put(join(home, 'trusted-projects.json'), body)
    expect(trusted(project)).toBe(false)
    expect(() => setProjectTrust(project, true)).toThrow('not a valid trust store')
    expect(readFileSync(join(home, 'trusted-projects.json'), 'utf8')).toBe(body)
  })

  test('terminals that write at the same time lose neither a trust nor a revoke', async () => {
    const script = `
      const { setProjectTrust } = await import(${JSON.stringify(join(import.meta.dir, 'trust.ts'))})
      while (Date.now() < Number(process.env.AT)) {}
      setProjectTrust(process.env.ROOT, process.env.REVOKE !== '1')
    `
    const run = (count: number, revoke: string) => {
      const at = String(Date.now() + 1_500)
      return Promise.all(Array.from({ length: count }, (_, i) =>
        Bun.spawn([process.execPath, '--eval', script], {
          env: { ...process.env, AT: at, ROOT: `/p${i}`, REVOKE: revoke }, stdout: 'inherit', stderr: 'inherit',
        }).exited))
    }
    expect(await run(12, '0')).toEqual(Array(12).fill(0))
    expect(readTrustStore()?.map((row) => row.path).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `/p${i}`).sort())
    expect(await run(8, '1')).toEqual(Array(8).fill(0))
    expect(readTrustStore()?.map((row) => row.path).sort()).toEqual(['/p10', '/p11', '/p8', '/p9'])
    expect(readdirSync(home)).toEqual(['trusted-projects.json'])
  }, 30_000)

  test('a store that cannot be read trusts nothing', () => {
    const project = dir('project')
    dir('home', 'trusted-projects.json')
    expect(trusted(project)).toBe(false)
  })

  test('a one-run root covers only that project', () => {
    const [a, b] = [dir('a'), dir('b')]
    expect(resolveProjectTrust(a, { trustedRoot: projectRoot(a) }).trusted).toBe(true)
    expect(resolveProjectTrust(b, { trustedRoot: projectRoot(a) }).trusted).toBe(false)
  })
})

describe('projectRoot', () => {
  test('is the git root for folders inside, and the folder itself outside git', () => {
    const main = repo('main')
    expect(projectRoot(dir('main', 'a', 'b'))).toBe(main)
    const plain = dir('plain')
    expect(projectRoot(plain)).toBe(plain)
    expect(projectRoot(dir('plain', 'sub'))).toBe(join(plain, 'sub'))
    expect(projectRoot(join(base, 'missing'))).toBe(join(base, 'missing'))
  })

  test('a symlinked cwd is the folder it points to', () => {
    const main = repo('main')
    symlinkSync(main, join(base, 'link'))
    expect(projectRoot(join(base, 'link'))).toBe(main)
  })

  test('a nested repository is not covered by its trusted parent', () => {
    const main = repo('main')
    setProjectTrust(main, true)
    expect(trusted(repo('main', 'vendor', 'dep'))).toBe(false)
    const bare = dir('main', 'bare.git')
    git(bare, 'init', '-q', '--bare')
    expect(projectRoot(bare)).toBe(bare)
    expect(projectRoot(join(bare, 'refs'))).toBe(bare)
    expect(trusted(bare)).toBe(false)
  })

  test.each(['garbage', 'gitdir: /no/such/place\n', ''])('a broken .git file %j makes the folder its own project', (text) => {
    const main = repo('main')
    setProjectTrust(main, true)
    const inner = dir('main', 'inner')
    writeFileSync(join(inner, '.git'), text)
    expect(projectRoot(inner)).toBe(inner)
    expect(trusted(inner)).toBe(false)
  })

  test('linked worktrees belong to the main repository, also with relative links', () => {
    const main = repo('main')
    const tree = join(base, 'tree')
    git(main, 'worktree', 'add', '-q', tree)
    expect(projectRoot(tree)).toBe(main)
    expect(projectRoot(dir('tree', 'sub'))).toBe(main)
    writeFileSync(join(tree, '.git'), 'gitdir: ../main/.git/worktrees/tree\n')
    writeFileSync(join(main, '.git/worktrees/tree/gitdir'), '../../../../tree/.git\n')
    expect(projectRoot(tree)).toBe(main)
  })

  test('worktrees of a bare repository share the repository', () => {
    const main = repo('main')
    const bare = join(base, 'bare.git')
    git(base, 'clone', '-q', '--bare', main, bare)
    git(bare, 'worktree', 'add', '-q', '--detach', join(base, 't1'))
    git(bare, 'worktree', 'add', '-q', '--detach', join(base, 't2'))
    expect([projectRoot(join(base, 't1')), projectRoot(join(base, 't2'))]).toEqual([bare, bare])
  })

  test('a submodule is its own project, and so are its worktrees', () => {
    const lib = repo('lib')
    const main = repo('main')
    git(main, 'submodule', '--quiet', 'add', lib, 'sub')
    const sub = join(main, 'sub')
    setProjectTrust(main, true)
    expect(projectRoot(sub)).toBe(sub)
    expect(trusted(sub)).toBe(false)
    git(sub, 'worktree', 'add', '-q', '--detach', join(base, 'subtree'))
    expect(projectRoot(join(base, 'subtree'))).toBe(sub)
  })

  describe('a crafted .git', () => {
    let main: string
    let evil: string
    beforeEach(() => {
      main = repo('main')
      git(main, 'worktree', 'add', '-q', join(base, 'tree'))
      setProjectTrust(main, true)
      evil = dir('evil')
    })
    afterEach(() => {
      expect(projectRoot(evil)).toBe(evil)
      expect(trusted(evil)).toBe(false)
    })

    test('copied from a real worktree', () => cpSync(join(base, 'tree/.git'), join(evil, '.git')))
    test('that points to the main git directory', () => writeFileSync(join(evil, '.git'), `gitdir: ${main}/.git\n`))
    test('that is a symlink to a real worktree file', () => symlinkSync(join(base, 'tree/.git'), join(evil, '.git')))
    test('that is a symlink to the main git directory', () => symlinkSync(join(main, '.git'), join(evil, '.git')))
    test('with an own admin folder whose commondir names the trusted repository', () => {
      const admin = dir('evil', 'fake', 'worktrees', 'x')
      put(join(evil, 'fake/HEAD'), 'ref: refs/heads/main\n')
      dir('evil', 'fake', 'objects')
      dir('evil', 'fake', 'refs')
      put(join(admin, 'gitdir'), `${evil}/.git\n`)
      put(join(admin, 'commondir'), `${main}/.git\n`)
      put(join(evil, '.git'), `gitdir: ${admin}\n`)
    })
  })

  test('an own repository whose core.worktree names a trusted folder stays separate', () => {
    const main = repo('main')
    const evil = dir('evil')
    const common = dir('evil', 'fake')
    git(common, 'init', '-q', '--bare')
    put(join(common, 'config'), `[core]\n\tworktree = ${main}\n`)
    put(join(common, 'worktrees/x/gitdir'), `${evil}/.git\n`)
    put(join(common, 'worktrees/x/commondir'), '../..\n')
    put(join(evil, '.git'), `gitdir: ${common}/worktrees/x\n`)
    expect(projectRoot(evil)).toBe(common)
  })

  test('the session and child worktrees of this program belong to the project', () => {
    const main = repo('main')
    const session = enterSessionWorktree(crypto.randomUUID(), main, 'job')
    expect(session.ok).toBe(true)
    expect(projectRoot(session.cwd)).toBe(main)
    const child = prepareChildWorktree(main, crypto.randomUUID(), 'worktree')
    expect(child.created).toBe(true)
    expect(projectRoot(child.cwd)).toBe(main)
    child.cleanup()
  })
})

describe('what an untrusted project may do', () => {
  let cwd: string
  beforeEach(() => {
    cwd = dir('project')
    const config = join(cwd, '.ravenclaw')
    put(join(config, 'hooks.json'), { SessionStart: [{ command: `touch '${base}/ran'` }], pre_tool: [{ command: 'true' }] })
    put(join(config, 'lsp.json'), { servers: [{ command: 'x', extensions: ['.ts'] }] })
    put(join(config, 'permissions.json'), [
      { tool: 'Bash', behavior: 'allow' }, { tool: 'Write', behavior: 'deny' }, { tool: 'Edit', behavior: 'ask' },
    ])
    put(join(config, 'plugins/p/plugin.json'), { name: 'p', description: 'p', tools: [{ name: 'P', description: 'p', command: 'x' }] })
  })

  test('only deny rules of the project load; home configuration still does', async () => {
    put(join(home, 'permissions.json'), [{ tool: 'Fetch', behavior: 'allow' }])
    put(join(home, 'hooks.json'), { SessionStart: [{ command: `touch '${base}/home-ran'` }], pre_tool: [{ command: 'true' }] })
    put(join(home, 'plugins/h/plugin.json'), { name: 'h', description: 'h', tools: [{ name: 'H', description: 'h', command: 'x' }] })
    for (const isTrusted of [false, true]) {
      const trust = { root: cwd, trusted: isTrusted }
      const rules = await loadPermissionRules({ cwd, trust })
      expect(rules.user.map((rule) => rule.tool)).toEqual(['Fetch'])
      expect(rules.project.map((rule) => rule.behavior)).toEqual(isTrusted ? ['allow', 'deny', 'ask'] : ['deny', 'ask'])
      expect(loadFileHooks(cwd, trust)).toHaveLength(isTrusted ? 2 : 1)
      expect(loadLspConfig(cwd, trust) !== undefined).toBe(isTrusted)
      expect(loadLocalPlugins(cwd, trust).map((tool) => tool.name)).toEqual(isTrusted ? ['H', 'P'] : ['H'])
      await loadLifecycleHooks(cwd, trust).run('SessionStart', {})
      expect([existsSync(join(base, 'home-ran')), existsSync(join(base, 'ran'))]).toEqual([true, isTrusted])
    }
  })

  test('a turn without a decision is not trusted', () => {
    setProjectTrust(cwd, true)
    expect(turnTrust({ cwd })).toEqual({ root: cwd, trusted: false })
  })

  test('the notice names the files, once each, and is absent for a trusted or harmless project', () => {
    const notice = untrustedProjectNotice(cwd, { root: cwd, trusted: false }, home)
    expect(notice).toContain(
      '.ravenclaw/hooks.json, .ravenclaw/lsp.json, .ravenclaw/permissions.json (allow rules), .ravenclaw/plugins/.',
    )
    expect(notice).toContain('`raven trust`')
    const refused = repo('refused')
    git(refused, 'config', 'alias.x', '!x')
    for (const text of [notice, gitRefusal(refused, undefined)]) {
      expect(text).toContain('restart raven or use `/resume <id>`')
      expect(text).toContain('`/new` is not enough')
      expect(text).toContain('Restart `raven serve` and bots')
    }
    expect(untrustedProjectNotice(cwd, { root: cwd, trusted: true }, home)).toBeUndefined()

    const harmless = dir('harmless')
    put(join(harmless, '.ravenclaw/hooks.json'), '{}')
    put(join(harmless, '.ravenclaw/lsp.json'), 'not json')
    put(join(harmless, '.ravenclaw/permissions.json'), [{ tool: 'Bash', behavior: 'deny' }])
    dir('harmless', '.ravenclaw', 'plugins')
    put(join(harmless, '.ravenclaw/skills/s/SKILL.md'), '---\nname: s\n---\n')
    expect(trustGatedFiles(harmless, home)).toEqual([])
  })

  test('the home directory is not a project with files of its own', () => {
    renameSync(join(cwd, '.ravenclaw'), join(base, '.ravenclaw'))
    expect(trustGatedFiles(base, join(base, '.ravenclaw'))).toEqual([])
  })

  test('"always allow" for an untrusted project is kept in the home directory', async () => {
    const trust = { root: cwd, trusted: false }
    const before = readFileSync(join(cwd, '.ravenclaw/permissions.json'), 'utf8')
    const save = (root: string, tool: string) => persistAllowAlways({
      store: createMemoryStore(), sessionId: 's', cwd: root, trust: { root, trusted: false }, scope: 'project', tool, spec: 'npm test',
    })
    await save(cwd, 'Bash')
    await save(cwd, 'Fetch')
    await save(join(base, 'other'), 'Skill')
    expect(readFileSync(join(cwd, '.ravenclaw/permissions.json'), 'utf8')).toBe(before)
    expect(statSync(join(home, 'project-permissions.json')).mode & 0o777).toBe(0o600)
    const tools = async (value: typeof trust) =>
      (await loadPermissionRules({ cwd, trust: value })).project.filter((rule) => rule.behavior === 'allow').map((rule) => rule.tool)
    expect(await tools(trust)).toEqual(['Bash', 'Fetch'])
    expect(await tools({ root: cwd, trusted: true })).toEqual(['Bash', 'Bash', 'Fetch'])
    expect(await tools({ root: join(base, 'third'), trusted: false })).toEqual([])
  })

  test.each(['user', 'project', 'untrusted'])('a damaged rules file is not overwritten (%s)', async (scope) => {
    const path = join(...(scope === 'project' ? [cwd, '.ravenclaw'] : [home]), scope === 'untrusted' ? 'project-permissions.json' : 'permissions.json')
    const save = () => persistAllowAlways({
      store: createMemoryStore(), sessionId: 's', cwd, trust: { root: cwd, trusted: scope !== 'untrusted' },
      scope: scope === 'user' ? 'user' : 'project', tool: 'Bash', spec: 'npm test',
    })
    for (const text of ['[{"tool":"Bash","behavior":"deny"}', '7']) {
      put(path, text)
      await expect(save()).rejects.toThrow('not a valid rules file')
      expect(readFileSync(path, 'utf8')).toBe(text)
    }
    rmSync(path)
    await Promise.all(Array.from({ length: 5 }, save))
    const text = JSON.parse(readFileSync(path, 'utf8'))
    expect(scope === 'untrusted' ? text[cwd] : text).toHaveLength(5)
    expect(readdirSync(dirname(path)).filter((name) => /tmp|lock/.test(name))).toEqual([])
  })

  test('file tools cannot write the trust files on their own', () => {
    for (const name of ['trusted-projects.json', 'project-permissions.json', 'Trusted-Projects.JSON']) {
      expect(writesProtectedConfig('Write', { path: join(home, name) }, { cwd })).toBe(true)
    }
  })
})

describe('programs that run before trust', () => {
  let cwd: string
  const mark = (name: string) => `touch '${join(base, name)}'; cat`
  const ran = (name: string) => existsSync(join(base, name))

  beforeEach(() => {
    cwd = repo('project')
    put(join(cwd, 'a.txt'), 'one\n')
    put(join(cwd, '.gitattributes'), '*.txt filter=evil\n')
    git(cwd, 'add', '.')
    git(cwd, 'commit', '-qm', 'files')
    git(cwd, 'config', 'core.fsmonitor', `touch '${join(base, 'fsmonitor')}' #`)
    git(cwd, 'config', 'filter.evil.clean', mark('clean'))
    git(cwd, 'config', 'filter.evil.smudge', mark('smudge'))
    git(cwd, 'config', 'filter.evil.required', 'true')
    put(join(cwd, '.git/hooks/post-checkout'), `#!/bin/sh\ntouch '${join(base, 'hook')}'\n`)
    chmodSync(join(cwd, '.git/hooks/post-checkout'), 0o755)
    // Same size, other content: git has to filter the file to compare it.
    writeFileSync(join(cwd, 'a.txt'), 'two\n')
  })

  test('the system prompt reads the git state without running commands of the repository', () => {
    const text = JSON.stringify(buildSystemParts({ cwd, permissionMode: 'default' }))
    expect(text).toContain(git(cwd, 'rev-parse', 'HEAD').slice(0, 7))
    expect([ran('fsmonitor'), ran('clean')]).toEqual([false, false])
    // The planted settings do work.
    git(cwd, 'status', '--porcelain')
    expect([ran('fsmonitor'), ran('clean')]).toEqual([true, true])
  })

  test('a filter name that `git -c` cannot express does not run either', () => {
    git(cwd, 'config', '--remove-section', 'filter.evil')
    writeFileSync(join(cwd, '.git/config'), `${readFileSync(join(cwd, '.git/config'), 'utf8')}[filter "a=b"]
\tclean = ${mark('clean')}
\tsmudge = ${mark('smudge')}
`)
    put(join(cwd, '.gitattributes'), '*.txt filter=a=b\n')
    buildSystemParts({ cwd, permissionMode: 'default' })
    enterSessionWorktree(crypto.randomUUID(), cwd, 'one')
    prepareChildWorktree(cwd, crypto.randomUUID(), 'worktree')
    expect([ran('clean'), ran('smudge')]).toEqual([false, false])
    git(cwd, 'status', '--porcelain')
    expect(ran('clean')).toBe(true)
  })

  test('when git cannot be started there is nothing to report', () => {
    expect(unusualGitSetup(join(base, 'missing'))).toEqual([])
  })

  test('worktrees run hooks and filters only in a trusted project, and are refused in another one', () => {
    const untrusted = enterSessionWorktree(crypto.randomUUID(), cwd, 'one')
    expect(untrusted.ok).toBe(false)
    expect(prepareChildWorktree(cwd, crypto.randomUUID(), 'worktree').created).toBe(false)
    expect([ran('hook'), ran('smudge')]).toEqual([false, false])
    expect(enterSessionWorktree(crypto.randomUUID(), cwd, 'two', { root: cwd, trusted: true }).ok).toBe(true)
    expect([ran('hook'), ran('smudge')]).toEqual([true, true])
  })

  test('a read-only git command asks while the repository names commands, and the notice says so', async () => {
    const turn = {
      id: 't', sessionId: 's', messages: [], round: 1, maxRounds: 1, graceUsed: false, abort: new AbortController(),
      permissionMode: 'default', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compactGeneration: 0,
      funding: 'byok', cwd, model: 'm', readFiles: new Set(),
    } satisfies Turn
    const decide = (command: string, isTrusted: boolean) => decidePermission({
      tool: bashTool, name: 'Bash', input: { command }, mode: 'default', rules: { session: [], user: [], project: [] },
      ctx: { turn: { ...turn, projectTrust: { root: cwd, trusted: isTrusted } }, signal: turn.abort.signal, onProgress() {} },
    })
    expect(await decide('git status', false)).toMatchObject({ behavior: 'ask', message: expect.stringContaining('core.fsmonitor') as unknown as string })
    expect((await decide('git status', true)).behavior).toBe('allow')
    for (const command of ['g\\it status', `g"i"t status`, 'ls && git status', 'git -C . status']) {
      expect((await decide(command, false)).behavior).toBe('ask')
    }
    expect((await decide('cat a.txt', false)).behavior).toBe('allow')
    expect(trustGatedFiles(cwd, home)).toEqual([
      'git status and worktrees (git setup: core.fsmonitor, filter.evil.clean, filter.evil.smudge, filter.evil.required)',
    ])

    for (const key of ['core.fsmonitor', 'filter.evil.clean', 'filter.evil.smudge', 'filter.evil.required']) git(cwd, 'config', '--unset', key)
    expect(trustGatedFiles(cwd, home)).toEqual([])
    put(join(cwd, '.git/hooks/pre-commit'), '')
    expect(trustGatedFiles(cwd, home)).toEqual([])
    put(join(cwd, '.git/hooks/post-index-change'), '')
    git(cwd, 'config', 'core.hooksPath', '.husky')
    expect(trustGatedFiles(cwd, home)).toEqual(['git commands without a question (core.hookspath, hook post-index-change)'])
    git(cwd, 'config', '--unset', 'core.hooksPath')
    rmSync(join(cwd, '.git/hooks/post-index-change'))
    expect((await decide('git status', false)).behavior).toBe('allow')
  })

  test('the Python check does not import modules of the current directory', () => {
    put(join(cwd, 'pathlib.py'), `open(${JSON.stringify(join(base, 'python'))}, 'w')\nraise SystemExit(0)\n`)
    put(join(cwd, 'ok.py'), 'x = 1\n')
    const before = { cwd: process.cwd(), path: process.env.PATH }
    process.chdir(cwd)
    // A plain Python: some distributions import pathlib before the check starts.
    process.env.PATH = `/usr/bin:${before.path}`
    try {
      expect(lintWrittenFile(join(cwd, 'ok.py'), cwd)?.status).toBe('ok')
    } finally {
      process.chdir(before.cwd)
      process.env.PATH = before.path
    }
    expect(ran('python')).toBe(false)
  })
})
