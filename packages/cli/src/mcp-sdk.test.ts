import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  saveMcpOAuthTokens,
  type McpServerConfig,
  type Tool,
  type ToolContext,
  type Turn,
} from '@ravenclaw/core'
import { loadConfiguredMcpTools, type LoadedMcpTools } from './mcp'
import { quoteForeignText } from './mcp-process'

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const sdkFixture = join(fixtures, 'mcp-sdk-server.ts')
const TIMEOUT = { timeout: 20_000 }

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function sdkServer(name: string, mode = ''): McpServerConfig {
  return { name, command: process.execPath, args: [sdkFixture, mode] }
}

function shServer(name: string, script: string, env?: Record<string, string>): McpServerConfig {
  return { name, command: 'sh', args: ['-c', script], ...(env ? { env } : {}) }
}

async function load(
  servers: McpServerConfig[],
  opts?: Parameters<typeof loadConfiguredMcpTools>[1],
): Promise<LoadedMcpTools> {
  const loaded = await loadConfiguredMcpTools(servers, opts)
  cleanups.push(() => loaded.close())
  return loaded
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'raven-mcp-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function tool(loaded: LoadedMcpTools, name: string): Tool {
  const found = loaded.tools.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`expected ${name}`)
  return found
}

function call(loaded: LoadedMcpTools, name: string, input: unknown = {}): Promise<string> {
  const turn: Turn = {
    id: 'turn_1',
    sessionId: 'sess_1',
    messages: [],
    round: 1,
    maxRounds: 80,
    graceUsed: false,
    abort: new AbortController(),
    permissionMode: 'default',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compactGeneration: 0,
    funding: 'byok',
    cwd: process.cwd(),
    model: 'dummy',
    readFiles: new Set(),
  }
  const ctx: ToolContext = { turn, signal: turn.abort.signal, onProgress() {} }
  return Promise.resolve(tool(loaded, name).execute(input, ctx)).then(String)
}

/** The rejection message, or a marker: Bun's `.rejects` blocks while a promise is pending. */
function failure(work: Promise<unknown>, ms = 3_000): Promise<string> {
  return Promise.race([
    work.then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve('still pending'), ms)),
  ])
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(done: () => boolean, ms = 3_000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (!done()) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return true
}

function readPid(path: string): number {
  const pid = existsSync(path) ? Number(readFileSync(path, 'utf8').trim()) : 0
  return Number.isInteger(pid) ? pid : 0
}

describe('MCP stdio against the official SDK', () => {
  test('initializes, lists and calls, and close ends the process', async () => {
    const loaded = await load([sdkServer('sdk')])
    expect(loaded.errors).toEqual([])
    expect(loaded.tools.map((row) => row.name)).toContain('sdk_echo')
    const text = 'first line\nsecond line\r\n한국어 🦅 {"a":1}'
    expect(await call(loaded, 'sdk_echo', { text })).toBe(text)
    const big = '가'.repeat(200_000)
    expect(await call(loaded, 'sdk_echo', { text: big })).toBe(big)

    expect(await call(loaded, 'sdk_ping')).toBe('pong {}')
    const pid = Number(await call(loaded, 'sdk_pid'))
    expect(alive(pid)).toBe(true)
    await loaded.close()
    expect(await until(() => !alive(pid))).toBe(true)
  }, TIMEOUT)

  test('servers that never answer are skipped, started together, and the rest load', async () => {
    const started = Date.now()
    const loaded = await load(
      [sdkServer('mute', 'silent'), sdkServer('ok'), sdkServer('mute-list', 'silent-list')],
      { timeouts: { initializeMs: 2_000, listToolsMs: 2_000 } },
    )
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(loaded.errors).toEqual([
      { name: 'mute', message: 'MCP initialize timed out after 2000 ms' },
      { name: 'mute-list', message: 'MCP tools/list timed out after 2000 ms' },
    ])
    expect(await call(loaded, 'sdk_echo', { text: 'hi' })).toBe('hi')
  }, TIMEOUT)

  test('the advice for a lost server fits the host', async () => {
    const loaded = await load([sdkServer('crashy')], { canResume: false })
    expect(await failure(call(loaded, 'sdk_crash'))).toBe(
      'MCP server "crashy" exited with code 7: crashed on purpose. ' +
      'It is not restarted automatically; a new session or a restart of RavenClaw starts it.',
    )
  }, TIMEOUT)

  test('a server that exits rejects pending and later calls and names itself', async () => {
    const loaded = await load([sdkServer('crashy'), sdkServer('ok')])
    const pending = failure(call(loaded, 'sdk_hang'))
    const crash = failure(call(loaded, 'sdk_crash'))
    const expected =
      'MCP server "crashy" exited with code 7: crashed on purpose. ' +
      'It is not restarted automatically; /resume or starting RavenClaw again starts it.'
    expect(await crash).toBe(expected)
    expect(await pending).toBe(expected)
    const later = Date.now()
    expect(await failure(call(loaded, 'sdk_echo', { text: 'x' }))).toBe(expected)
    expect(Date.now() - later).toBeLessThan(500)

    expect(loaded.slots()).toEqual([
      { name: 'crashy', state: 'failed', error: expected },
      { name: 'ok', state: 'ready' },
    ])
    expect(await call(loaded, 'ListMcpResources')).toBe(`crashy  failed: ${expected}`)
    expect(await call(loaded, 'ListMcpResources', { server: 'ok' })).toBe('no MCP resources')
    // Not started again, and its tools keep answering with the reason.
    expect(await loaded.refresh()).toEqual([])
    expect(loaded.slots()[0]?.state).toBe('failed')
    expect(loaded.errors).toEqual([{ name: 'crashy', message: expected }])
    expect(loaded.tools.map((row) => row.name)).toContain('sdk_crash')
  }, TIMEOUT)
})

describe('MCP stdio process handling', () => {
  test('a timed out server is killed with its children, even if they ignore SIGTERM', async () => {
    const dir = tempDir()
    const script = `trap '' TERM; echo $$ > ${dir}/parent; sleep 60 & echo $! > ${dir}/child; while :; do wait; done`
    const loaded = await load([shServer('stubborn', script)], {
      timeouts: { initializeMs: 300, stopMs: 200 },
    })
    expect(loaded.errors[0]?.message).toContain('timed out')
    const pids = [readPid(`${dir}/parent`), readPid(`${dir}/child`)]
    expect(pids.every((pid) => pid > 0)).toBe(true)
    expect(await until(() => pids.every((pid) => !alive(pid)))).toBe(true)
  }, TIMEOUT)

  test('children left behind by a server that exits are ended', async () => {
    const dir = tempDir()
    const loaded = await load([
      shServer('left', `sleep 60 & echo $! > ${dir}/child; exit 3`),
    ])
    expect(loaded.errors).toEqual([{ name: 'left', message: 'MCP server "left" exited with code 3' }])
    const pid = readPid(`${dir}/child`)
    expect(pid).toBeGreaterThan(0)
    expect(await until(() => !alive(pid))).toBe(true)
  }, TIMEOUT)

  test('an exit during startup quotes a bounded stderr without configured env values', async () => {
    const loaded = await load([
      shServer('leaky', `yes 'noise line' | head -n 5000 >&2; echo "bad token $TOKEN" >&2; exit 1`, {
        TOKEN: 'tok-super-secret',
      }),
    ])
    const message = loaded.errors[0]?.message ?? ''
    expect(message).toStartWith('MCP server "leaky" exited with code 1: ')
    expect(message).toEndWith('bad token [redacted]')
    expect(message).not.toContain('tok-super-secret')
    expect(message.length).toBeLessThan(700)
  }, TIMEOUT)

  test('an error reply from the server is bounded and does not repeat env values', async () => {
    const reply = `{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":"no access for $TOKEN $(printf %02000d 0)"}}`
    const loaded = await load([
      shServer('denied', `read line; printf '%s\\n' "${reply.replaceAll('"', '\\"')}"; cat`, {
        TOKEN: 'tok-super-secret',
      }),
    ])
    const message = loaded.errors[0]?.message ?? ''
    expect(message).toStartWith('no access for [redacted] 000')
    expect(message.length).toBeLessThan(700)
  }, TIMEOUT)

  test('an answer written just before the exit is not lost', async () => {
    const init = '{"jsonrpc":"2.0","id":1,"result":{}}'
    const list = '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"last"}]}}'
    const loaded = await load([
      shServer('brief', `read a; echo '${init}'; read b; read c; echo '${list}'; exit 0`),
    ])
    expect(loaded.errors).toEqual([])
    expect(await failure(call(loaded, 'last'))).toStartWith('MCP server "brief" exited with code 0')
  }, TIMEOUT)

  test('a server that closes its output is ended instead of leaving calls pending', async () => {
    const dir = tempDir()
    const loaded = await load([
      shServer('deaf', `echo $$ > ${dir}/pid; exec >&-; exec sleep 60`),
    ])
    expect(loaded.errors[0]?.message).toContain('MCP server "deaf" closed its output')
    const pid = readPid(`${dir}/pid`)
    expect(pid).toBeGreaterThan(0)
    expect(await until(() => !alive(pid))).toBe(true)
  }, TIMEOUT)

  test('closing the pool ends a server that is still connecting', async () => {
    const dir = tempDir()
    const script = `if [ -e ${dir}/seen ]; then echo $$ > ${dir}/pid; exec sleep 60; fi; : > ${dir}/seen; exit 1`
    const loaded = await load([shServer('slow', script)])
    expect(loaded.errors).toHaveLength(1)
    void loaded.refresh()
    expect(await until(() => readPid(`${dir}/pid`) > 0)).toBe(true)
    await loaded.close()
    expect(await until(() => !alive(readPid(`${dir}/pid`)))).toBe(true)
    expect(await loaded.refresh()).toEqual([])
  }, TIMEOUT)

  test('a server that keeps timing out is tried 3 times, further apart, and keeps its error', async () => {
    const dir = tempDir()
    const loaded = await load([shServer('mute', `echo x >> ${dir}/starts; exec sleep 60`)], {
      timeouts: { initializeMs: 200, stopMs: 200, retryMs: 600 },
    })
    const starts = () => readFileSync(`${dir}/starts`, 'utf8').trim().split('\n').length
    const reason = [{ name: 'mute', message: 'MCP initialize timed out after 200 ms' }]
    expect(loaded.errors).toEqual(reason)
    const settled = () => until(() => loaded.slots()[0]?.state === 'dead')

    const began = Date.now()
    await loaded.refresh()
    expect(Date.now() - began).toBeLessThan(150)
    expect(loaded.slots()[0]?.state).toBe('connecting')
    expect(loaded.errors).toEqual(reason)
    expect(await settled()).toBe(true)
    expect(starts()).toBe(2)

    await loaded.refresh()
    expect(loaded.slots()[0]?.state).toBe('dead')
    expect(starts()).toBe(2)
    await Bun.sleep(650)
    await loaded.refresh()
    expect(await until(() => starts() === 3)).toBe(true)
    expect(await settled()).toBe(true)

    await Bun.sleep(1_300)
    await loaded.refresh()
    await Bun.sleep(100)
    expect(starts()).toBe(3)
    expect(loaded.errors).toEqual(reason)
  }, TIMEOUT)

  test('output without a newline is cut off at 64 MB and the server is ended', async () => {
    const dir = tempDir()
    const loaded = await load([
      shServer('flood', `echo $$ > ${dir}/pid; head -c 70000000 /dev/zero | tr '\\0' x; exec sleep 60`),
    ])
    expect(loaded.errors).toEqual([
      { name: 'flood', message: 'MCP server "flood" sent a line over 67108864 bytes' },
    ])
    expect(await until(() => !alive(readPid(`${dir}/pid`)))).toBe(true)
  }, TIMEOUT)
})

describe('MCP over HTTP at startup', () => {
  test('a silent server times out and an echoed header is not repeated', async () => {
    const http = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        if (new URL(req.url).pathname === '/mute') await new Promise((resolve) => setTimeout(resolve, 3_000))
        const token = req.headers.get('authorization') ?? ''
        if (new URL(req.url).pathname === '/late') {
          const body = (await req.json()) as { id?: number; method: string }
          if (body.id === undefined) return new Response(null, { status: 202 })
          if (body.method !== 'resources/list') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [], capabilities: { resources: {} } } })
          }
        }
        return new Response(`denied ${token} / ${token.split(' ')[1]}`, { status: 403 })
      },
    })
    cleanups.push(() => http.stop(true))
    const headers = { Authorization: 'Bearer tok-super-secret' }
    const loaded = await load(
      [
        { name: 'mute', type: 'http', url: `http://127.0.0.1:${http.port}/mute`, headers },
        { name: 'denied', type: 'http', url: `http://127.0.0.1:${http.port}/denied`, headers },
        { name: 'late', type: 'http', url: `http://127.0.0.1:${http.port}/late`, headers },
      ],
      { timeouts: { initializeMs: 300 } },
    )
    expect(loaded.errors).toEqual([
      { name: 'mute', message: 'MCP initialize timed out after 300 ms' },
      { name: 'denied', message: 'denied [redacted] / [redacted]' },
    ])
    expect(await call(loaded, 'ListMcpResources')).toBe('late  failed: denied [redacted] / [redacted]')
  }, TIMEOUT)
})

describe('quoteForeignText', () => {
  const quote = (text: string, server: Partial<McpServerConfig>) =>
    quoteForeignText(text, { name: 'x', ...server }, 'start')

  test('removes secrets from flags, URLs and env, and leaves short and ordinary values', () => {
    const args = [
      '--token', 'flag-secret-1',
      '--api-key=flag-secret-2',
      '--apiKey', 'flag-secret-3',
      '--header', 'Authorization: Bearer flag-secret-4',
      '-e', 'GITHUB_TOKEN=flag-secret-5',
      'https://user-one:pass%2Fword@host.test/mcp?key=query%2Fsecret&n=1',
      '--root', '/srv/project',
      '--verbose', '--no-auth', '--port=80800000',
    ]
    for (const secret of [1, 2, 3, 4, 5].map((n) => `flag-secret-${n}`)) {
      expect(quote(`got ${secret}!`, { args })).toBe('got [redacted]!')
    }
    expect(quote('user-one pass/word pass%2Fword query/secret query%2Fsecret', { args })).toBe(
      Array(5).fill('[redacted]').join(' '),
    )
    for (const header of [
      ['-H', 'Authorization: Bearer flag-secret-6'], ['-H', 'X-Custom: flag-secret-6'], ['-HAuthorization: Bearer flag-secret-6'],
      ['-H=X-Api-Key: flag-secret-6'], ['--http', 'x-api-key:flag-secret-6'],
    ]) {
      expect({ header, text: quote('got flag-secret-6!', { args: header }) }).toEqual({ header, text: 'got [redacted]!' })
    }
    expect(quote('Bearer flag-secret-6', { args: ['-H', 'Authorization: Bearer flag-secret-6'] })).toBe('[redacted]')
    expect(quote('listen on 127.0.0.1:80800000 as localhost:80800000', { args: ['-H', '127.0.0.1:80800000', '-H', 'localhost:80800000'] }))
      .toBe('listen on 127.0.0.1:80800000 as localhost:80800000')
    const plain = 'cannot open /srv/project on host.test port 80800000 --verbose n=1'
    expect(quote(plain, { args, env: { A: '1', B: 'on' } })).toBe(plain)
    expect(quote('url-secret', { url: 'https://h.test/mcp?x=url-secret' })).toBe('[redacted]')
    expect(quote('v=secret', { env: { V: 'secret' } })).toBe('v=[redacted]')
  })

  test('removes stored OAuth tokens', () => {
    const home = tempDir()
    const before = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    try {
      saveMcpOAuthTokens('x', { accessToken: 'access-secret', refreshToken: 'refresh-secret' }, home)
      expect(quote('a access-secret r refresh-secret', { oauth: { clientId: 'c' } })).toBe(
        'a [redacted] r [redacted]',
      )
    } finally {
      if (before === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = before
    }
  })
})
