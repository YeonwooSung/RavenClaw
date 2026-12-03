import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Tool } from '@ravenclaw/core'
import { parseArgv } from './args'
import { bootCli, resumeRuntime } from './engine'
import { runExec } from './exec'

const originalFetch = globalThis.fetch
const originalHome = process.env.RAVENCLAW_HOME
const homes: string[] = []
afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalHome === undefined) delete process.env.RAVENCLAW_HOME
  else process.env.RAVENCLAW_HOME = originalHome
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function setupHome(connected: boolean): string {
  const home = mkdtempSync(join(tmpdir(), 'raven-plan-cli-'))
  homes.push(home)
  process.env.RAVENCLAW_HOME = home
  writeFileSync(join(home, '.env'), 'OPENAI_API_KEY=sk-do-not-use\nOPENAI_BASE_URL=https://other.invalid/v1\n')
  if (connected) {
    const dir = join(home, 'chatgpt')
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, 'connection.json'), JSON.stringify({
      hostId: 'urn:uuid:test-host', clientId: 'oaiapp_test', connection: {
        subject: 'user', idToken: 'test-id', accessToken: 'plan-token', refreshToken: 'refresh',
        scopes: ['chatgpt.tokens.use.direct'], expiresAt: Date.now() + 3600_000,
      },
    }), { mode: 0o600 })
  }
  return home
}

test('accepts the ChatGPT account commands and explicit plan provider', () => {
  expect(parseArgv(['auth', 'login', 'chatgpt'])).toMatchObject({ cmd: 'auth', prompt: 'login chatgpt' })
  expect(parseArgv(['exec', '--provider', 'chatgpt_plan', 'hi'])).toMatchObject({
    cmd: 'exec', flags: { provider: 'chatgpt_plan' }, prompt: 'hi',
  })
})

test('an explicit plan session fails without login even when an API key is present', async () => {
  setupHome(false)
  await expect(bootCli({ flags: { provider: 'chatgpt_plan' }, lockHolder: 'exec' }))
    .rejects.toThrow('raven auth login chatgpt')
})

test('CLI selects the account model, executes a local tool and resumes with plan funding', async () => {
  const home = setupHome(true)
  writeFileSync(join(home, 'config.yaml'), 'provider: anthropic\nmodel: claude-sonnet-4\n')
  const requests: Array<{ url: string; body: Record<string, unknown> }> = []
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' }
  const tool: Tool = {
    name: 'Echo', description: 'Echo text', inputSchema: { type: 'object' },
    parse: (value) => ({ ok: true, value }),
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    checkPermissions: async () => ({ behavior: 'allow', reason: 'rule' }),
    execute: async () => ({ ok: true, content: 'local tool result' }),
  }
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer plan-token')
    if (String(url).endsWith('/models')) return Response.json({ models: [
      { slug: 'gpt-6.2-sol', visibility: 'list' }, { slug: 'gpt-6.2-astra', visibility: 'list' },
    ] })
    const body = JSON.parse(String(init?.body))
    requests.push({ url: String(url), body })
    const events: object[] = requests.length === 1 ? [
      { type: 'response.output_item.done', item: reasoning },
      { type: 'response.output_item.done', item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'Echo', arguments: '{}' } },
    ] : [{ type: 'response.output_text.delta', delta: 'done' }]
    events.push({ type: 'response.completed' })
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
  }) as typeof fetch
  const flags = parseArgv(['exec', '--provider', 'chatgpt_plan', 'echo']).flags
  const runtime = await bootCli({ flags, cwd: home, tools: [tool], surface: 'headless', lockHolder: 'exec' })
  const id = runtime.engine.session.id
  expect(runtime.engine.session).toMatchObject({ model: 'gpt-6.2-sol', funding: 'chatgpt_plan' })
  expect(runtime.modelResolver?.resolve('claude-sonnet-4').ok).toBe(false)
  const result = await runExec({ prompt: 'echo', engine: runtime.engine, write: () => {}, closeEngine: false })
  expect(result.end.reason).toBe('completed')
  expect(result.text).toBe('done')
  expect(requests.map((request) => request.url)).toEqual(Array(2).fill('https://api.openai.com/v1/responses'))
  expect(requests[1]?.body.input).toContainEqual(reasoning)
  expect(requests[1]?.body.input).toContainEqual({ type: 'function_call_output', call_id: 'call_1', output: 'local tool result' })
  const selection = runtime.modelResolver?.resolve('gpt-6.2-astra')
  if (!selection?.ok) throw new Error('Expected second plan model to resolve.')
  await runtime.engine.setModel(selection.profile, selection.provider)
  await runtime.engine.close()
  const booted = await bootCli({ flags, cwd: home, createSession: false, lockHolder: 'tui' })
  const resumed = await resumeRuntime(booted, id)
  expect(resumed.provider.id).toBe('chatgpt_plan')
  expect(resumed.engine.session.funding).toBe('chatgpt_plan')
  expect(resumed.config.profile.id).toBe('gpt-6.2-astra')
  await resumed.engine.close()
})
