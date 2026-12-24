import { Verification } from '../loop/verification'
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { estimateTokens } from '../loop/budget'
import { assembleRequest, streamModel, maybeCompact, type LoopState } from '../loop/phases'
import { createMemoryStore } from '../session/memory-store'
import type {
  CompactPolicy,
  ContentBlock,
  Message,
  ModelProfile,
  Provider,
  SessionRecord,
  StreamEvent,
  SystemPart,
  TokenUsage,
  ToolContext,
} from '../types'
import { writeTool } from '../tools/write'
import { clearLastRequestAt, markLastRequestAt } from './last-request'
import { defaultCompactPolicy } from './policy'

const TEST_DIR = mkdtempSync(join(tmpdir(), 'raven-test-cwd-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function model(over: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'test',
    contextWindow: 32_000,
    reserveOutputTokens: 3_200,
    inputUsdPerMTok: 0,
    outputUsdPerMTok: 0,
    cacheReadUsdPerMTok: 0,
    cacheWriteUsdPerMTok: 0,
    supportsThinking: false,
    ...over,
  }
}

function compact(over: Partial<CompactPolicy> = {}): CompactPolicy {
  return { ...defaultCompactPolicy(), protectLastMessages: 2, ...over }
}

function session(): SessionRecord {
  return {
    id: 's1',
    createdAt: 1,
    updatedAt: 1,
    cwd: TEST_DIR,
    model: 'test',
    permissionMode: 'default',
    compactGeneration: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    funding: 'byok',
  }
}

function user(id: string, text: string, createdAt: number): Message {
  return { id, role: 'user', blocks: [{ type: 'text', text }], createdAt }
}

function asstText(
  id: string,
  text: string,
  createdAt: number,
  usage?: TokenUsage,
): Message {
  const msg: Extract<Message, { role: 'assistant' }> = {
    id,
    role: 'assistant',
    blocks: [{ type: 'text', text }],
    createdAt,
  }
  if (usage) msg.usage = usage
  return msg
}

function dummyProvider(): Provider {
  return {
    id: 'fake',
    apiMode: 'openai_compat',
    profile(id: string) {
      return model({ id })
    },
    async *stream() {
      yield { type: 'stop', reason: null }
    },
  }
}

async function drain(state: LoopState) {
  const events: StreamEvent[] = []
  const gen = maybeCompact(state)
  while (true) {
    const next = await gen.next()
    if (next.done) return { events, result: next.value }
    events.push(next.value)
  }
}

/** One old Read of `size` characters that a clearing removes, then a reply for which the server reported `reported` tokens. */
async function clearOne(size: number, reported: number, compactFailures: number) {
  const messages: Message[] = [
    user('u0', 'go', 1),
    { id: 'a0', role: 'assistant', blocks: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { path: 'a.ts' } }], createdAt: 2 },
    { id: 't0', role: 'tool', toolUseId: 'r1', ok: true, blocks: [{ type: 'text', text: 'x'.repeat(size) }], createdAt: 3 },
    asstText('a1', 'read', 4), user('u1', 'and?', 5),
    asstText('a2', 'ok', 6, { input: 1_000, output: 0, cacheRead: reported - 2_000, cacheWrite: 1_000 }),
  ]
  const state = await makeState({ messages, compactFailures, persist: false })
  for (const msg of messages) {
    if (msg.role === 'user') await state.store.persistUser('s1', msg)
    else if (msg.role === 'tool') await state.store.persistToolResults('s1', [msg])
    else if (msg.id === 'a0') await state.store.persistToolCalls('s1', msg)
    else await state.store.persistAssistant('s1', msg)
  }
  return { state, ...(await drain(state)) }
}

async function makeState(over: {
  messages: Message[]
  compact?: CompactPolicy
  model?: ModelProfile
  compactFailures?: number
  persist?: boolean
  system?: SystemPart[]
}): Promise<LoopState> {
  const store = createMemoryStore()
  const sess = session()
  clearLastRequestAt(sess.id)
  await store.createSession(sess)
  if (over.persist !== false) {
    for (const msg of over.messages) {
      if (msg.role === 'user') await store.persistUser(sess.id, msg)
      else if (msg.role === 'assistant') await store.persistAssistant(sess.id, msg)
      else await store.persistToolResults(sess.id, [msg])
    }
  }
  // A shared directory can hold a plan or todos of its own, which compaction restores.
  const cwd = mkdtempSync(join(tmpdir(), 'raven-compact-'))
  tempDirs.push(cwd)
  const state: LoopState = {
    turn: {
      id: 't1',
      sessionId: sess.id,
      messages: over.messages,
      round: 1,
      maxRounds: 8,
      graceUsed: false,
      abort: new AbortController(),
      permissionMode: 'default',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compactGeneration: 0,
      funding: 'byok',
      cwd,
      model: 'test',
      readFiles: new Set(),
    },
    tools: [],
    provider: dummyProvider(),
    store,
    compact: over.compact ?? compact(),
    model: over.model ?? model(),
    async askUser() {
      return 'deny'
    },
    lastHadToolUse: false,
    pendingText: '',
    pendingThinking: '',
    pendingToolCalls: [],
    pendingUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    streamAborted: false,
    assistantMessage: null,
    toolResults: [],
    compactFailures: over.compactFailures ?? 0,
    lastStopReason: null,
    fallbackUsed: false,
    outputEscalated: false,
    outputNudges: 0,
    schemaNudges: 0,
    emptyNudges: 0,
    thinkingNudges: 0,
    stopNudges: 0,
    verification: new Verification(),
  }
  if (over.system !== undefined) state.system = over.system
  return state
}

describe('maybeCompact', () => {
  test('tiny messages continue without compacting', async () => {
    const state = await makeState({
      messages: [user('u1', 'hi', 1)],
    })
    const { events, result } = await drain(state)
    expect(result).toEqual({ action: 'continue' })
    expect(events).toEqual([])
    expect(state.turn.compactGeneration).toBe(0)
    expect(state.turn.messages.map((msg) => msg.id)).toEqual(['u1'])
  })

  test('compact off + over hard limit → context_full', async () => {
    const state = await makeState({
      messages: [user('u1', 'x'.repeat(4_000), 1)],
      compact: compact({ enabled: false, blockingBufferWhenManual: 10 }),
      model: model({ contextWindow: 200, reserveOutputTokens: 20 }),
    })
    const { result } = await drain(state)
    expect(result).toEqual({ action: 'return', end: { reason: 'context_full' } })
  })

  test('anchored over threshold yields compact and bumps generation', async () => {
    const messages = [
      user('u0', 'old', 1),
      asstText('a0', 'old reply', 2),
      user('u1', 'recent', 3),
      asstText('a1', 'recent reply', 4, {
        input: 150,
        output: 20,
        cacheRead: 10,
        cacheWrite: 0,
      }),
    ]
    const state = await makeState({
      messages,
      compact: compact({ autoCompactBuffer: 13, blockingBufferWhenManual: 10 }),
      model: model({ contextWindow: 200, reserveOutputTokens: 20 }),
    })
    const { events, result } = await drain(state)
    expect(result).toEqual({ action: 'continue' })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'compact', generation: 1 })
    expect(state.turn.compactGeneration).toBe(1)
    expect(state.turn.messages.some((msg) => msg.id === 'u0')).toBe(false)
  })

  test('high retained usage waits for new material instead of summarizing every round', async () => {
    const usage = { input: 26000, output: 50, cacheRead: 0, cacheWrite: 0 }
    const state = await makeState({ messages: [
      user('u0', 'important task', 1), asstText('a0', 'plan', 2),
      user('u1', 'continue', 3), asstText('a1', 'working', 4, usage),
    ] })
    await drain(state)
    expect(state.turn.compactGeneration).toBe(1)
    expect((await drain(state)).events).toHaveLength(0)
    for (let i = 0; i < 5; i++) {
      const u = user('new-u' + i, 'continue', 5 + i * 2)
      const a = asstText('new-a' + i, 'working', 6 + i * 2, usage)
      await state.store.persistUser('s1', u as Extract<Message, {role: 'user'}>)
      await state.store.persistAssistant('s1', a as Extract<Message, {role: 'assistant'}>)
      state.turn.messages.push(u, a)
      expect((await drain(state)).events).toHaveLength(0)
    }
    state.turn.messages.push(user('large', 'x'.repeat(16000), 17))
    expect((await drain(state)).events[0]?.type).toBe('compact')
  })

  test('a proactive summary still permits one recovery on a provider overflow', async () => {
    const state = await makeState({ messages: [
      user('u0', 'old', 1), asstText('a0', 'old', 2),
      user('u1', 'task', 3), asstText('a1', 'working', 4,
        { input: 24000, output: 50, cacheRead: 0, cacheWrite: 0 }),
    ] })
    await drain(state)
    expect(state.turn.compactGeneration).toBe(1)
    let attempts = 0
    state.provider = {
      ...dummyProvider(),
      async *stream() {
        if (++attempts === 1) throw Object.assign(new Error('context length exceeded'), { status: 413 })
        yield { type: 'text_delta', text: 'recovered' }
      },
    }
    const events = []
    for await (const event of streamModel(state, assembleRequest(state))) events.push(event.type)
    expect(events).toEqual(['compact', 'text_delta'])
    expect(attempts).toBe(2)
    expect(state.turn.compactGeneration).toBe(2)
  })

  test('circuit-breaker skips after 3 failures', async () => {
    const messages = [
      user('u0', 'old', 1),
      asstText('a0', 'old reply', 2, {
        input: 150,
        output: 20,
        cacheRead: 10,
        cacheWrite: 0,
      }),
      user('u1', 'recent', 3),
      asstText('a1', 'ok', 4),
    ]
    const state = await makeState({
      messages,
      compact: compact({ autoCompactBuffer: 13, blockingBufferWhenManual: 10 }),
      model: model({ contextWindow: 200, reserveOutputTokens: 20 }),
      compactFailures: 3,
    })
    const { events, result } = await drain(state)
    expect(result).toEqual({ action: 'continue' })
    expect(events).toEqual([])
    expect(state.turn.compactGeneration).toBe(0)
    expect(state.turn.messages.map((msg) => msg.id)).toEqual(['u0', 'a0', 'u1', 'a1'])
  })

  test('cache expiry with enough tokens yields compact', async () => {
    const messages = [
      user('u0', 'x'.repeat(4_000), 1),
      asstText('a0', 'y'.repeat(4_000), 2),
      user('u1', 'recent', 3),
      asstText('a1', 'ok', 4),
    ]
    const state = await makeState({ messages })
    markLastRequestAt(state.turn.sessionId, Date.now() - 4_000_000)
    const { events, result } = await drain(state)
    expect(result).toEqual({ action: 'continue' })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'compact', generation: 1 })
    expect(state.turn.compactGeneration).toBe(1)
    expect(state.turn.messages.some((msg) => msg.id === 'u0')).toBe(false)
  })

  test('fresh last request does not compact under the token window', async () => {
    const messages = [
      user('u0', 'x'.repeat(4_000), 1),
      asstText('a0', 'y'.repeat(4_000), 2),
      user('u1', 'recent', 3),
      asstText('a1', 'ok', 4),
    ]
    const state = await makeState({ messages })
    markLastRequestAt(state.turn.sessionId, Date.now())
    const { events, result } = await drain(state)
    expect(result).toEqual({ action: 'continue' })
    expect(events).toEqual([])
    expect(state.turn.compactGeneration).toBe(0)
    expect(state.turn.messages.map((msg) => msg.id)).toEqual(['u0', 'a0', 'u1', 'a1'])
  })

  // Hard limit 29,000 tokens, threshold 15,800.
  const over = 'x'.repeat(4 * 30_000)

  test('without usage, a transcript over the hard limit is compacted', async () => {
    const state = await makeState({
      messages: [user('u0', over, 1), asstText('a0', 'ok', 2), user('u1', 'recent', 3), asstText('a1', 'ok', 4)],
    })
    const { events, result } = await drain(state)
    expect(result).toEqual({ action: 'continue' })
    expect(events).toMatchObject([{ type: 'compact', generation: 1 }])
    expect(estimateTokens(state.turn.messages)).toBeLessThan(1_000)
    expect((await drain(state)).events).toEqual([])
  })

  test('without usage, nothing to cut ends the turn only over the hard limit', async () => {
    const full = await makeState({ messages: [user('u0', over, 1)] })
    expect(await drain(full)).toEqual({ events: [], result: { action: 'return', end: { reason: 'context_full' } } })
    const fits = await makeState({ messages: [user('u0', 'x'.repeat(4 * 20_000), 1)] })
    expect(await drain(fits)).toEqual({ events: [], result: { action: 'continue' } })
  })

  test('without usage, a compaction that does not shrink the transcript ends the turn', async () => {
    const state = await makeState({
      messages: [user('u0', 'old', 1), asstText('a0', 'ok', 2), user('u1', over, 3), asstText('a1', 'ok', 4)],
    })
    const { events, result } = await drain(state)
    expect(events).toHaveLength(1)
    expect(result).toEqual({ action: 'return', end: { reason: 'context_full' } })
  })

  test('a smaller transcript is still sent when the estimate stays over the limit', async () => {
    const state = await makeState({
      messages: [user('u0', over, 1), asstText('a0', 'ok', 2), user('u1', over, 3), asstText('a1', 'ok', 4)],
    })
    const { events, result } = await drain(state)
    expect(events).toHaveLength(1)
    expect(result).toEqual({ action: 'continue' })

    // If the provider refuses it, the overflow recovery still has its one attempt.
    let attempts = 0
    state.provider = {
      ...dummyProvider(),
      async *stream() {
        attempts += 1
        throw Object.assign(new Error('context length exceeded'), { retryable: false, status: 400 })
      },
    }
    const gen = streamModel(state, assembleRequest(state))
    let next = await gen.next()
    while (!next.done) next = await gen.next()
    expect(next.value).toEqual({ action: 'return', end: { reason: 'context_full' } })
    expect(attempts).toBe(2)
    expect(state.turn.compactGeneration).toBe(2)
  })

  test('with usage, compactions that do not shrink count toward the failure limit', async () => {
    const usage = { input: 26_000, output: 50, cacheRead: 0, cacheWrite: 0 }
    const state = await makeState({
      messages: [user('u0', 'old', 1), asstText('a0', 'ok', 2), user('u1', over, 3), asstText('a1', 'ok', 4, usage)],
    })
    const results = []
    for (let i = 0; i < 4; i++) {
      // Only the previous summary is outside the tail.
      state.compact = compact({ protectLastMessages: state.turn.messages.length - 1 })
      const { events, result } = await drain(state)
      results.push([events.length, result.action])
      state.turn.messages.push(asstText(`new${i}`, 'ok', 5 + i, usage))
    }
    expect(results).toEqual([[1, 'continue'], [1, 'continue'], [1, 'continue'], [0, 'continue']])
  })

  test('without usage, a compaction that frees less than its notes take still lets the turn go on', async () => {
    const note = `Todos:\n- [pending] ${'n'.repeat(800)}`
    const notes: Message = {
      id: 'n0', role: 'user', createdAt: 3, blocks: [{ type: 'text', text: note, midTurn: 'hint', restored: true }],
    }
    const state = await makeState({
      messages: [user('u0', 'old', 1), asstText('a0', 'y'.repeat(400), 2), notes, user('u1', over, 4), asstText('a1', 'ok', 5)],
    })
    state.todos = [{ id: 't', status: 'pending', text: 'n'.repeat(800) }]
    const before = estimateTokens(state.turn.messages)
    const { events, result } = await drain(state)
    expect(events.map((event) => event.type)).toEqual(['compact'])
    expect(estimateTokens(state.turn.messages)).toBeLessThan(before)
    expect(result).toEqual({ action: 'continue' })
    // It still counts as a failure, or one would run every round.
    expect(state.compactFailures).toBe(1)
  })

  const usageOf = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 })

  test('a prompt measured at the hard limit is still sent when it cannot shrink', async () => {
    const state = await makeState({
      messages: [user('u0', 'old', 1), asstText('a0', 'ok', 2), user('u1', 'go', 3), asstText('a1', 'ok', 4, usageOf(29_500))],
    })
    const { events, result } = await drain(state)
    expect([events.length, result]).toEqual([1, { action: 'continue' }])
    const uncut = await makeState({ messages: [user('u0', 'go', 1), asstText('a0', 'ok', 2, usageOf(29_500))] })
    expect(await drain(uncut)).toEqual({ events: [], result: { action: 'continue' } })

    // A refusal then gets one recovery.
    let attempts = 0
    state.provider = {
      ...dummyProvider(),
      async *stream() {
        attempts += 1
        throw Object.assign(new Error('context length exceeded'), { retryable: false, status: 400 })
      },
    }
    const gen = streamModel(state, assembleRequest(state))
    let next = await gen.next()
    while (!next.done) next = await gen.next()
    expect(next.value).toEqual({ action: 'return', end: { reason: 'context_full' } })
    expect(attempts).toBe(2)
  })

  test('a compaction that cannot be stored does not end a measured turn', async () => {
    const run = async (last: Message) => {
      const state = await makeState({
        messages: [user('u0', over, 1), asstText('a0', 'ok', 2), user('u1', 'go', 3), last],
        compactFailures: 2,
      })
      state.store.spliceCompactPath = async () => {
        throw new Error('disk full')
      }
      return (await drain(state)).result
    }
    expect(await run(asstText('a1', 'ok', 4, usageOf(29_500)))).toEqual({ action: 'continue' })
    expect(await run(asstText('a1', 'ok', 4))).toEqual({ action: 'return', end: { reason: 'context_full' } })
  })

  test('after the failure limit, each time at the hard limit gets one more compaction', async () => {
    const state = await makeState({
      messages: [user('u0', 'old', 1), asstText('a0', 'ok', 2), user('u1', 'go', 3)],
      compact: compact({ llmSummarize: true }),
      compactFailures: 3,
      persist: false,
    })
    state.store.spliceCompactPath = async () => {}
    let summaries = 0
    let useful = false
    state.provider = {
      ...dummyProvider(),
      async *stream() {
        summaries += 1
        yield { type: 'text_delta', text: useful ? 'short' : 'x'.repeat(60_000 * summaries) }
      },
    }
    // The cheap steps clear a Read result and leave a Fetch result.
    let n = 0
    const round = async (name: string, input: number) => {
      const id = `r${++n}`
      state.turn.messages.push(
        { id: `a-${id}`, role: 'assistant', blocks: [{ type: 'tool_use', id, name, input: {} }], createdAt: 10 + n, usage: usageOf(input) },
        { id: `t-${id}`, role: 'tool', toolUseId: id, ok: true, blocks: [{ type: 'text', text: 'y'.repeat(16_000) }], createdAt: 10 + n },
        asstText(`b-${id}`, 'ok', 10 + n, usageOf(input)),
        user(`u-${id}`, 'go', 10 + n),
      )
      const { result } = await drain(state)
      return [summaries, result.action]
    }
    expect(await round('Read', 29_500)).toEqual([1, 'continue'])
    // Still at the limit: the requests are sent, without a second summary.
    expect(await round('Read', 29_500)).toEqual([1, 'continue'])
    expect(await round('Fetch', 29_500)).toEqual([1, 'continue'])
    // Back under the limit, and then at it again.
    expect(await round('Fetch', 10_000)).toEqual([1, 'continue'])
    expect(await round('Fetch', 29_500)).toEqual([2, 'continue'])
    expect(await round('Fetch', 10_000)).toEqual([2, 'continue'])
    useful = true
    expect(await round('Fetch', 29_500)).toEqual([3, 'continue'])
    expect(state.compactFailures).toBe(0)
  })

  test('with compaction off, a prompt at the hard limit ends the turn at once', async () => {
    const messages = [user('u0', over, 1), asstText('a0', 'ok', 2), user('u1', 'go', 3), asstText('a1', 'ok', 4, usageOf(29_000))]
    const state = await makeState({ messages, compact: compact({ enabled: false }) })
    expect(await drain(state)).toEqual({ events: [], result: { action: 'return', end: { reason: 'context_full' } } })
    expect(state.turn.messages).toEqual(messages)
  })

  test('with compaction off, a low measured prompt outweighs a high estimate', async () => {
    const messages = [user('u0', over, 1), asstText('a0', 'ok', 2, usageOf(10_000)), user('u1', 'go', 3)]
    const state = await makeState({ messages, compact: compact({ enabled: false }) })
    expect(await drain(state)).toEqual({ events: [], result: { action: 'continue' } })
  })

  test('usage from before a compaction in an earlier turn is not a measurement', async () => {
    // The summary row was written after the reply that it stands in front of.
    const messages = [user('s', 'summary', 9), asstText('stub', '(continuing)', 9), user('u0', 'old', 1),
      asstText('a0', 'ok', 2, usageOf(40_000)), user('u1', 'go', 10)]
    for (const enabled of [true, false]) {
      const state = await makeState({ messages: [...messages], compact: compact({ enabled }) })
      expect(await drain(state)).toEqual({ events: [], result: { action: 'continue' } })
    }
  })

  test('an overflow after the failure limit gets one recovery and then ends the turn', async () => {
    const state = await makeState({
      messages: [user('u0', 'old', 1), asstText('a0', 'ok', 2), user('u1', over, 3), asstText('a1', 'ok', 4, usageOf(20_000))],
      compactFailures: 3,
    })
    expect(await drain(state)).toEqual({ events: [], result: { action: 'continue' } })
    let attempts = 0
    state.provider = {
      ...dummyProvider(),
      async *stream() {
        attempts += 1
        throw Object.assign(new Error('context length exceeded'), { retryable: false, status: 400 })
      },
    }
    const gen = streamModel(state, assembleRequest(state))
    let next = await gen.next()
    while (!next.done) next = await gen.next()
    expect(next.value).toEqual({ action: 'return', end: { reason: 'context_full' } })
    expect(attempts).toBe(2)
  })

  test('a recovery after a proactive compaction fits together with a carried skill note', async () => {
    const skill = `Skill deploy:\n${'k'.repeat(5_000)}`
    const notes: Message = {
      id: 'n', role: 'user', createdAt: 1,
      blocks: [{ type: 'text', text: skill, midTurn: 'hint', restored: true, source: { kind: 'skill', name: 'deploy' } }],
    }
    const rows = Array.from({ length: 6 }, (_, i) => [
      user(`u${i}`, 'q'.repeat(10_000), 2), asstText(`a${i}`, 'r'.repeat(10_000), 2),
    ]).flat()
    const state = await makeState({ messages: [notes, ...rows], compact: compact({ protectLastMessages: 20 }) })
    const dir = join(state.turn.cwd, '.ravenclaw', 'skills', 'deploy')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: deploy\n---\nbody')
    state.compactBoundaryId = 'n'
    let sent = 0
    state.provider = {
      ...dummyProvider(),
      async *stream(req) {
        sent += 1
        if (JSON.stringify(req.messages).length > 55_000) {
          throw Object.assign(new Error('context length exceeded'), { retryable: false, status: 400 })
        }
        yield { type: 'text_delta', text: 'ok' }
        yield { type: 'stop', reason: 'end' }
      },
    }
    const gen = streamModel(state, assembleRequest(state))
    let next = await gen.next()
    while (!next.done) next = await gen.next()
    expect(next.value).toEqual({ action: 'continue' })
    expect(sent).toBe(2)
    expect(JSON.stringify(state.turn.messages.at(-1))).toContain('Skill deploy')
  })

  test('a recovery of a very short transcript keeps the current prompt and whole tool pairs', async () => {
    const tools = (n: number): Message[] => [
      { id: `c${n}`, role: 'assistant', blocks: [{ type: 'tool_use', id: `t${n}`, name: 'Echo', input: {} }], createdAt: 3 },
      { id: `r${n}`, role: 'tool', toolUseId: `t${n}`, ok: true, blocks: [{ type: 'text', text: 'x' }], createdAt: 3 },
    ]
    const old = [user('u0', 'old', 1), asstText('a0', 'ok', 1)]
    const prompt = user('p', 'now', 2)
    const cases: Array<[Message[], string[]]> = [
      [[...old, prompt], ['p']],
      [[...old, prompt, ...tools(1)], ['p', 'c1', 'r1']],
      [[...old, user('u1', 'old', 1), asstText('a1', 'ok', 1), prompt, ...tools(1), ...tools(2)], ['p', 'c1', 'r1', 'c2', 'r2']],
      // Keeping the prompt here would free nothing.
      [[old[0]!, prompt, ...tools(1), ...tools(2), ...tools(3)], ['c3', 'r3']],
    ]
    for (const [messages, kept] of cases) {
      const state = await makeState({ messages: [], compact: compact({ protectLastMessages: 20 }) })
      for (const msg of messages) {
        if (msg.role === 'user') await state.store.persistUser('s1', msg)
        else if (msg.role === 'tool') await state.store.persistToolResults('s1', [msg])
        else if (msg.blocks.some((block) => block.type === 'tool_use')) await state.store.persistToolCalls('s1', msg)
        else await state.store.persistAssistant('s1', msg)
      }
      state.turn.messages = messages
      state.compactBoundaryId = messages[0]!.id
      let calls = 0
      state.provider = {
        ...dummyProvider(),
        async *stream() {
          calls += 1
          if (calls === 1) throw Object.assign(new Error('context length exceeded'), { retryable: false, status: 400 })
          yield { type: 'stop', reason: 'end' }
        },
      }
      const gen = streamModel(state, assembleRequest(state))
      while (!(await gen.next()).done) { /* run to the end */ }
      const ids = new Set(messages.map((msg) => msg.id))
      expect(state.turn.messages.map((msg) => msg.id).filter((id) => ids.has(id))).toEqual(kept)
    }
  })

  test('compact leaves MEMORY system snapshot untouched', async () => {
    const memoryPart: SystemPart = {
      tier: 'stable',
      text: 'MEMORY.md unique-bytes-xyz',
    }
    const messages = [
      user('u0', 'old', 1),
      asstText('a0', 'old reply', 2),
      user('u1', 'recent', 3),
      asstText('a1', 'recent reply', 4, {
        input: 150,
        output: 20,
        cacheRead: 10,
        cacheWrite: 0,
      }),
    ]
    const state = await makeState({
      system: [memoryPart],
      messages,
      compact: compact({ autoCompactBuffer: 13, blockingBufferWhenManual: 10 }),
      model: model({ contextWindow: 200, reserveOutputTokens: 20 }),
    })
    const before = JSON.stringify(state.system)
    const { events, result } = await drain(state)
    expect(result).toEqual({ action: 'continue' })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'compact', generation: 1 })
    expect(JSON.stringify(state.system)).toBe(before)
    expect(state.system?.some((p) => 'text' in p && p.text.includes('unique-bytes-xyz'))).toBe(
      true,
    )
    const blob = JSON.stringify(state.turn.messages)
    expect(blob.includes('unique-bytes-xyz') && state.system === undefined).toBe(false)
  })

  test('maybeCompact forgets this-turn Reads that left the tail', async () => {
    const readBlock: ContentBlock = {
      type: 'tool_use',
      id: 'r1',
      name: 'Read',
      input: { path: 'a.ts' },
    }
    const messages: Message[] = [
      user('u0', 'old', 1),
      { id: 'a0', role: 'assistant', blocks: [readBlock], createdAt: 2 },
      {
        id: 't0',
        role: 'tool',
        toolUseId: 'r1',
        ok: true,
        blocks: [{ type: 'text', text: 'export const n = 1' }],
        createdAt: 3,
      },
      user('u1', 'recent', 4),
      asstText('a1', 'recent reply', 5, {
        input: 150,
        output: 20,
        cacheRead: 10,
        cacheWrite: 0,
      }),
    ]
    const state = await makeState({
      messages,
      compact: compact({ autoCompactBuffer: 13, blockingBufferWhenManual: 10, protectLastMessages: 2 }),
      model: model({ contextWindow: 200, reserveOutputTokens: 20 }),
      persist: false,
    })
    for (const msg of messages) {
      if (msg.role === 'user') await state.store.persistUser(state.turn.sessionId, msg)
      else if (msg.role === 'assistant') {
        const hasTools = msg.blocks.some((block) => block.type === 'tool_use')
        if (hasTools) await state.store.persistToolCalls(state.turn.sessionId, msg)
        else await state.store.persistAssistant(state.turn.sessionId, msg)
      } else {
        await state.store.persistToolResults(state.turn.sessionId, [msg])
      }
    }
    state.turn.readFiles.add('/tmp/a.ts')
    if (!state.turn.readFileMtimes) state.turn.readFileMtimes = new Map()
    state.turn.readFileMtimes.set('/tmp/a.ts', 1)

    const { events, result } = await drain(state)
    expect(result).toEqual({ action: 'continue' })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'compact', generation: 1 })
    expect(
      state.turn.messages.some(
        (msg) =>
          msg.role === 'assistant' &&
          msg.blocks.some((block) => block.type === 'tool_use' && block.name === 'Read'),
      ),
    ).toBe(false)
    expect(state.turn.readFiles.has('/tmp/a.ts')).toBe(false)
    expect(state.turn.readFileMtimes?.has('/tmp/a.ts')).toBe(false)
  })

  for (const [when, size, failures] of [['the context is mostly free', 1_000, 0], ['compaction stopped after failures', 50_000, 3]] as const) {
    test(`old results keep their text while ${when}`, async () => {
      const read = (id: string, at: number): Message[] => [
        { id: `a-${id}`, role: 'assistant', blocks: [{ type: 'tool_use', id, name: 'Read', input: { path: 'a.ts' } }], createdAt: at },
        { id: `t-${id}`, role: 'tool', toolUseId: id, ok: true, blocks: [{ type: 'text', text: 'x'.repeat(size) }], createdAt: at + 1 },
      ]
      const messages = [user('u0', 'go', 1), ...read('r1', 2), ...read('r2', 4)]
      const state = await makeState({ messages, persist: false, compactFailures: failures })
      state.turn.readFiles.add('/tmp/a.ts')
      const { events, result } = await drain(state)
      expect(result).toEqual({ action: 'continue' })
      expect(events).toEqual([])
      expect(state.turn.messages).toEqual(messages)
    })
  }

  // A compaction starts at 14,776 reported tokens. Of the 16,000 here, 6,000, 14,000 or 15,750 are left.
  for (const [size, failures, decision] of [
    [40_000, 0, 'skip'], [8_000, 0, 'skip'], [1_000, 0, 'compact'], [40_000, 2, 'skip'],
  ] as const) {
    test(`a reported size counts without the results cleared since: ${size} characters, ${failures} failures`, async () => {
      const { events, state } = await clearOne(size, 16_000, failures)
      expect(events.map((event) => event.type)).toEqual(decision === 'skip' ? [] : ['compact'])
      if (decision === 'skip') expect(JSON.stringify(state.turn.messages)).toContain('[cleared Read output]')
    })
  }

  test('at the failure limit the reported size decides as it is', async () => {
    const { events } = await clearOne(40_000, 29_500, 3)
    expect(events.map((event) => event.type)).toEqual(['compact'])
  })

  test('a result over the budget is cut before its first request, also after compaction stopped', async () => {
    for (const compactFailures of [0, 3]) {
      const messages: Message[] = [
        user('u0', 'go', 1),
        { id: 'a0', role: 'assistant', blocks: [{ type: 'tool_use', id: 'g1', name: 'Grep', input: {} }], createdAt: 2 },
        { id: 't0', role: 'tool', toolUseId: 'g1', ok: true, blocks: [{ type: 'text', text: 'y'.repeat(100_400) }], createdAt: 3 },
        asstText('a1', 'ok', 4),
      ]
      const state = await makeState({ messages, persist: false, compactFailures, model: model({ contextWindow: 200_000 }) })
      await drain(state)
      expect(JSON.stringify(state.turn.messages[2]?.blocks)).toContain('[truncated 100400 characters]')
    }
  })

  test('cheap-only stubbed Read then Write requires a new Read', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-cheap-read-'))
    tempDirs.push(cwd)
    writeFileSync(join(cwd, 'a.ts'), 'old')
    const resolved = resolve(cwd, 'a.ts')
    const readBlock: ContentBlock = {
      type: 'tool_use',
      id: 'r1',
      name: 'Read',
      input: { path: 'a.ts' },
    }
    const messages: Message[] = [
      user('u0', 'old', 1),
      { id: 'a0', role: 'assistant', blocks: [readBlock], createdAt: 2 },
      {
        id: 't0',
        role: 'tool',
        toolUseId: 'r1',
        ok: true,
        blocks: [{ type: 'text', text: 'x'.repeat(100_000) }],
        createdAt: 3,
      },
      user('u1', 'recent', 4),
      asstText('a1', 'recent reply', 5),
    ]
    const state = await makeState({
      messages,
      compact: compact({ protectLastMessages: 2 }),
      persist: false,
    })
    state.turn.cwd = cwd
    state.turn.readFiles.add(resolved)
    if (!state.turn.readFileMtimes) state.turn.readFileMtimes = new Map()
    state.turn.readFileMtimes.set(resolved, 1)

    const { events, result } = await drain(state)
    expect(result).toEqual({ action: 'continue' })
    expect(events).toEqual([])
    const stubbed = state.turn.messages.find((msg) => msg.id === 't0')
    expect(stubbed && stubbed.role === 'tool' ? stubbed.blocks[0] : undefined).toEqual({
      type: 'text',
      text: '[cleared Read output]',
    })
    expect(state.turn.readFiles.has(resolved)).toBe(false)

    const ctx: ToolContext = {
      turn: state.turn,
      signal: state.turn.abort.signal,
      onProgress() {},
    }
    const out = await writeTool.execute({ path: 'a.ts', content: 'x' }, ctx)
    expect(out).toBe('Write failed: path must be Read first: a.ts')
    expect(readFileSync(join(cwd, 'a.ts'), 'utf8')).toBe('old')
  })
})
