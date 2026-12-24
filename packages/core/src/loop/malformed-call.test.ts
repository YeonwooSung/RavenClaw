import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../session/memory-store'
import type {
  Message,
  ModelProfile,
  Provider,
  ProviderChunk,
  ProviderRequest,
  RoundEnd,
  SessionRecord,
  StreamEvent,
  Tool,
} from '../types'
import { createSessionEngine } from './session-engine'
import { unpairedToolUseIds } from './pairing'

const model: ModelProfile = {
  id: 'dummy',
  contextWindow: 32_000,
  reserveOutputTokens: 3_200,
  inputUsdPerMTok: 0,
  outputUsdPerMTok: 0,
  cacheReadUsdPerMTok: 0,
  cacheWriteUsdPerMTok: 0,
  supportsThinking: false,
}

const bad = (id: string, raw: string, name = 'Probe'): ProviderChunk => ({
  type: 'tool_call',
  id,
  name,
  input: { must: 'not be stored' },
  parseError: { message: 'arguments are not valid JSON: Unexpected EOF', raw },
})
const good = (id: string): ProviderChunk => ({ type: 'tool_call', id, name: 'Probe', input: {} })
const useTools: ProviderChunk = { type: 'stop', reason: 'tool_use' }
const done: ProviderChunk[] = [
  { type: 'text_delta', text: 'done' },
  { type: 'stop', reason: 'end' },
]

async function runTurn(script: (n: number) => ProviderChunk[]) {
  const cwd = mkdtempSync(join(tmpdir(), 'raven-malformed-'))
  try {
    // Hooks are shell commands, so each run leaves a line in a file.
    mkdirSync(join(cwd, '.ravenclaw'))
    const hook = (event: string) => [{ command: `echo ${event} >> hooks.log` }]
    writeFileSync(
      join(cwd, '.ravenclaw', 'hooks.json'),
      JSON.stringify({ PreToolUse: hook('PreToolUse'), PostToolUse: hook('PostToolUse') }),
    )
    const store = createMemoryStore()
    const session: SessionRecord = {
      id: 's',
      createdAt: 1,
      updatedAt: 1,
      cwd,
      model: 'dummy',
      permissionMode: 'default',
      compactGeneration: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      funding: 'byok',
    }
    await store.createSession(session)
    const requests: ProviderRequest[] = []
    const provider: Provider = {
      id: 'fake',
      apiMode: 'openai_compat',
      profile: () => model,
      async *stream(req) {
        requests.push(structuredClone(req))
        yield* script(requests.length)
      },
    }
    // What touched the tool, in order.
    const touched: string[] = []
    const probe: Tool = {
      name: 'Probe',
      description: 'probe',
      inputSchema: { type: 'object' },
      parse: (input: unknown) => ({ ok: true as const, value: input }),
      isConcurrencySafe: () => true,
      isReadOnly: () => true,
      async checkPermissions() {
        touched.push('permission')
        return { behavior: 'allow' as const, reason: 'mode' as const }
      },
      async execute() {
        touched.push('execute')
        return 'ran'
      },
    }
    const engine = await createSessionEngine({
      session,
      projectTrust: { root: cwd, trusted: true },
      provider,
      store,
      tools: [probe],
      model,
      compact: {
        enabled: false,
        autoCompactBuffer: 13_000,
        blockingBufferWhenManual: 0,
        protectLastMessages: 20,
        keepRecentFiles: 5,
        maxCharsPerRestoredFile: 5_000,
        maxCharsRestoredFilesTotal: 50_000,
        maxCharsPerRestoredSkill: 5_000,
        maxCharsRestoredSkillsTotal: 25_000,
        maxConsecutiveFailures: 3,
        llmSummarize: false,
      },
      maxRounds: 20,
      askUser: async () => 'deny',
    })
    const events: StreamEvent[] = []
    const gen = engine.submitMessage('go')
    let end: RoundEnd | undefined
    while (end === undefined) {
      const next = await gen.next()
      if (next.done) end = next.value
      else events.push(next.value)
    }
    const stored = (await store.loadSession('s'))?.messages ?? []
    await engine.close()
    const log = join(cwd, 'hooks.log')
    const hooks = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
    return { end, events, requests, stored, touched, hooks }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

type ToolRow = Extract<Message, { role: 'tool' }>
const toolRows = (messages: Message[]) => messages.filter((m): m is ToolRow => m.role === 'tool')
const textOf = (row: Message | undefined) =>
  (row?.blocks ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('')

describe('a tool call with malformed arguments', () => {
  test('gets a failed result without hooks, permissions or execute, and the model can retry', async () => {
    const raw = '{"path": "a'
    const out = await runTurn((n) => (n === 1 ? [bad('t1', raw), useTools] : n === 2 ? [good('t2'), useTools] : done))
    expect(out.end).toEqual({ reason: 'completed' })
    // Only the retry reached the tool.
    expect(out.touched).toEqual(['permission', 'execute'])
    expect(out.hooks).toEqual(['PreToolUse', 'PostToolUse'])

    const sent = out.requests[1]?.messages ?? []
    const call = sent.find((m) => m.role === 'assistant')
    expect(call?.blocks).toEqual([{ type: 'tool_use', id: 't1', name: 'Probe', input: {} }])
    const [row] = toolRows(sent)
    expect(row).toMatchObject({ toolUseId: 't1', ok: false })
    expect(textOf(row)).toStartWith('parse_failed: arguments are not valid JSON: Unexpected EOF')
    expect(textOf(row)).toContain(raw)

    expect(out.events).toContainEqual({ type: 'tool_call', id: 't1', name: 'Probe', input: {} })
    expect(out.events).toContainEqual({
      type: 'tool_result',
      id: 't1',
      result: { toolUseId: 't1', ok: false, content: textOf(row) },
    })
    expect(unpairedToolUseIds(out.stored)).toEqual([])
    expect(toolRows(out.stored).map((m) => [m.toolUseId, m.ok])).toEqual([['t1', false], ['t2', true]])
    expect(JSON.stringify(out.stored)).not.toContain('not be stored')
  })

  test('says so when no arguments arrived', async () => {
    const out = await runTurn((n) => (n === 1 ? [bad('t1', ''), useTools] : done))
    expect(textOf(toolRows(out.stored)[0])).toEndWith('No arguments were received.')
    expect(out.touched).toEqual([])
  })

  test('does not stop the other calls in the same reply', async () => {
    const out = await runTurn((n) => (n === 1 ? [good('a'), bad('b', '{'), good('c'), useTools] : done))
    expect(toolRows(out.stored).map((m) => [m.toolUseId, m.ok])).toEqual([['a', true], ['b', false], ['c', true]])
    expect(out.touched.filter((t) => t === 'execute')).toHaveLength(2)
  })

  test('shows only a short sample of long arguments and never splits a character', async () => {
    const out = await runTurn((n) =>
      n === 1 ? [bad('t1', `x${'😀'.repeat(5_000)}MIDDLE${'😀'.repeat(5_000)}x`), useTools] : done)
    const text = textOf(toolRows(out.stored)[0])
    expect(text.length).toBeLessThan(500)
    expect(text).not.toContain('MIDDLE')
    expect(text).toContain('😀')
    expect(/[\uD800-\uDFFF]/u.test(text)).toBe(false)
  })

  test('repeated without end, the stall guard ends the turn', async () => {
    const out = await runTurn((n) => (n > 15 ? done : [bad(`t${n}`, '{'), useTools]))
    expect(out.end).toEqual({ reason: 'tool_stalled' })
    expect(out.requests.length).toBeLessThan(10)
    expect(out.touched).toEqual([])
    expect(out.hooks).toEqual([])
    expect(unpairedToolUseIds(out.stored)).toEqual([])
  })
})
