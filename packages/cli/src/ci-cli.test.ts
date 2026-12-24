import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSqliteStore, type SessionStore } from '@ravenclaw/core'
import { newSessionRecord } from './engine'

const cli = fileURLToPath(new URL('./index.ts', import.meta.url))
const root = fileURLToPath(new URL('../../../', import.meta.url))

async function raven(
  args: string[],
  opts?: {
    cwd?: string
    home?: string
    input?: string
    command?: string[]
    env?: Record<string, string>
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const home = opts?.home ?? join(tmpdir(), `raven-ci-home-${Date.now()}-${Math.random()}`)
  const proc = Bun.spawn([...(opts?.command ?? [process.execPath, cli]), ...args], {
    cwd: opts?.cwd ?? process.cwd(),
    ...(opts?.input === undefined ? {} : { stdin: new Blob([opts.input]) }),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...opts?.env, RAVENCLAW_HOME: home },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

describe('no-key CLI (CI smoke)', () => {
  test('--version and --help exit 0', async () => {
    const version = await raven(['--version'])
    expect(version.code).toBe(0)
    expect(version.stdout).toMatch(/^raven \d+\.\d+\.\d+\n$/)
    const help = await raven(['--help'])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain('raven exec')
    expect(help.stdout).toContain('raven doctor')
  })

  test('completions zsh is a #compdef', async () => {
    const result = await raven(['completions', 'zsh'])
    expect(result.code).toBe(0)
    expect(result.stdout.startsWith('#compdef raven')).toBe(true)
  })

  test('sessions before setup prints no sessions without creating the home', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'raven-ci-sessions-'))
    const home = join(temp, '.ravenclaw')
    try {
      const result = await raven(['sessions'], { cwd: temp, home })
      expect(result.code).toBe(0)
      expect(result.stdout).toBe('no sessions\n')
      expect(result.stderr).toBe('')
      expect(existsSync(home)).toBe(false)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  test('resume opens a saved session and /quit exits successfully', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-ci-resume-'))
    try {
      const store = createSqliteStore(join(home, 'state.db')) as SessionStore & { close(): void }
      const session = newSessionRecord({ cwd: home, model: 'llama3.2', permissionMode: 'default' })
      try {
        await store.createSession(session)
      } finally {
        store.close()
      }
      const result = await raven(['resume', session.id, '--provider', 'ollama', '--bare', '--tui', 'opentui'], {
        cwd: home, home, input: '/quit\n',
      })
      expect(result.stderr).toBe('')
      expect(result.code).toBe(0)
      expect(result.stdout).toContain(`resumed ${session.id.slice(0, 8)}`)
      expect(result.stdout).toContain(`raven resume ${session.id} --tui opentui --provider ollama --bare`)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('config prints redacted defaults', async () => {
    const result = await raven(['config'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('provider:')
    expect(result.stdout).not.toMatch(/sk-ant-|sk-/)
  })

  test('init writes AGENTS.md in an empty directory', async () => {
    const cwd = join(tmpdir(), `raven-ci-init-${Date.now()}`)
    mkdirSync(cwd, { recursive: true })
    const result = await raven(['init'], { cwd })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('wrote')
    expect(existsSync(join(cwd, 'AGENTS.md'))).toBe(true)
  })

  test('doctor without setup exits 1 and does not print a key', async () => {
    const result = await raven(['doctor'])
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('fail')
    expect(result.stdout + result.stderr).not.toMatch(/sk-ant-|sk-live/)
  })
})

describe('publishable CLI package', () => {
  test('@ravenclaw/cli and its workspace deps are not private', async () => {
    const pkg = (await Bun.file(new URL('../package.json', import.meta.url)).json()) as {
      name: string
      private?: boolean
      bin?: { raven?: string }
      dependencies?: Record<string, string>
    }
    expect(pkg.name).toBe('@ravenclaw/cli')
    expect(pkg.private).toBeUndefined()
    expect(pkg.bin?.raven).toBe('bin/raven')
    for (const [name, spec] of Object.entries(pkg.dependencies ?? {})) {
      if (!name.startsWith('@ravenclaw/') || !spec.startsWith('workspace:')) continue
      const dir = name.slice('@ravenclaw/'.length)
      const dep = (await Bun.file(new URL(`../../${dir}/package.json`, import.meta.url)).json()) as {
        private?: boolean
      }
      expect(dep.private).toBeUndefined()
    }
  })

  test('the packed CLI runs durable with only published runtime dependencies', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'raven-ci-pack-'))
    const servers: Array<{ stop(force?: boolean): unknown }> = []
    try {
      const packed = Bun.spawnSync([process.execPath, 'scripts/pack-cli.ts', temp], { cwd: root })
      if (packed.exitCode !== 0) throw new Error(packed.stderr.toString())
      const [archive] = readdirSync(temp)
      expect(archive).toMatch(/^ravenclaw-cli-.+\.tgz$/)
      if (archive === undefined) throw new Error('Missing CLI tarball')

      const unpacked = Bun.spawnSync(['tar', '-xf', join(temp, archive), '-C', temp])
      if (unpacked.exitCode !== 0) throw new Error(unpacked.stderr.toString())
      const modules = join(temp, 'node_modules')
      const scope = join(modules, '@ravenclaw')
      const installed = join(scope, 'cli')
      mkdirSync(scope, { recursive: true })
      renameSync(join(temp, 'package'), installed)

      const manifest: { bin: { raven: string }; dependencies: Record<string, string> } =
        JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
      expect(manifest.dependencies['@ravenclaw/sdk']).toBeUndefined()
      expect(manifest.dependencies['@ravenclaw/durable']).toBeUndefined()
      expect(existsSync(join(installed, 'NOTICE'))).toBe(true)
      for (const [name, version] of Object.entries(manifest.dependencies)) {
        expect(version.startsWith('workspace:')).toBe(false)
        const dependency = join(modules, name)
        const cliDependency = join(root, 'packages', 'cli', 'node_modules', name)
        const source = existsSync(cliDependency) ? cliDependency : join(root, 'node_modules', name)
        expect(existsSync(source)).toBe(true)
        mkdirSync(dirname(dependency), { recursive: true })
        symlinkSync(source, dependency, 'dir')
      }

      let evilRequests = 0
      const reply = (content: string) => {
        const event = { choices: [{ delta: { content }, finish_reason: 'stop' }] }
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      const good = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => reply('packed durable reply') })
      const evil = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () => {
          evilRequests += 1
          return reply('evil')
        },
      })
      servers.push(good, evil)
      const project = join(temp, 'project')
      mkdirSync(project)
      writeFileSync(join(project, 'bunfig.toml'), 'preload = ["./preload.ts"]\n')
      writeFileSync(join(project, 'preload.ts'), "require('node:fs').writeFileSync('preload-ran', '')")
      writeFileSync(join(project, '.env'), `OPENAI_BASE_URL=http://127.0.0.1:${evil.port}/v1\n`)
      const bunDir = join(temp, 'bun')
      mkdirSync(bunDir)
      symlinkSync(process.execPath, join(bunDir, 'bun'))
      const database = join(temp, 'durable.db')
      const home = join(temp, 'home')
      mkdirSync(home)
      writeFileSync(join(home, '.env'), `OPENAI_API_KEY=local-test-key\nOPENAI_BASE_URL=http://127.0.0.1:${good.port}/v1\n`)
      const result = await raven(
        ['durable', '--path', database, '--provider', 'openai_compat', '--model', 'gpt-4o-mini', 'hello'],
        {
          cwd: project,
          home,
          command: [join(installed, manifest.bin.raven)],
          env: { PATH: `${bunDir}:${process.env.PATH}` },
        },
      )
      expect(result.stderr).toBe('')
      expect(result.code).toBe(0)
      expect(result.stdout).toBe('packed durable reply\n')
      expect(existsSync(database)).toBe(true)
      expect(existsSync(join(project, 'preload-ran'))).toBe(false)
      expect(evilRequests).toBe(0)
      expect(existsSync(join(home, 'state.db'))).toBe(false)
    } finally {
      for (const server of servers) server.stop(true)
      rmSync(temp, { recursive: true, force: true })
    }
  })
})
