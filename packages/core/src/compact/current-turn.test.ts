import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { estimateTokens } from '../loop/budget'
import { midTurnKind } from '../loop/repair'
import { createSessionEngine } from '../loop/session-engine'
import { createMemoryStore } from '../session/memory-store'
import { createSqliteStore } from '../session/sqlite-store'
import type {
  CompactPolicy, Message, ModelProfile, Provider, ProviderRequest, RoundEnd, SessionEngine, SessionRecord, SessionStore, StreamEvent, Tool,
} from '../types'
import { defaultCompactPolicy } from './policy'
import { compactSummary, mechanicalSummary } from './summarize'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'raven-current-turn-'))
  dirs.push(dir)
  return dir
}

const stores: Array<[string, () => SessionStore]> = [
  ['memory', () => createMemoryStore()],
  ['sqlite', () => createSqliteStore(join(temp(), 'state.db'))],
]

const model: ModelProfile = {
  id: 'dummy', contextWindow: 32_000, reserveOutputTokens: 4_000, inputUsdPerMTok: 0, outputUsdPerMTok: 0,
  cacheReadUsdPerMTok: 0, cacheWriteUsdPerMTok: 0, supportsThinking: false,
}

const textOf = (msg: Message): string => msg.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
const sent = (request: ProviderRequest): string => request.messages.map(textOf).join('\n')
const row = (msg: Message): string => `${midTurnKind(msg) ?? msg.role}: ${textOf(msg).trim().slice(0, 40)}`

/** Old Bash results are cleared before a compaction, those of Fetch are not. */
const output = (name: 'Bash' | 'Fetch'): Tool => ({
  name,
  description: 'output',
  inputSchema: { type: 'object' },
  parse: (value) => ({ ok: true, value }),
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  checkPermissions: async () => ({ behavior: 'allow', reason: 'mode' }),
  execute: async (input) => `out ${'x'.repeat((input as { chars: number }).chars)}`,
})

interface Turn {
  /** The size of each tool result, one list per round. */
  rounds?: number[][]
  tool?: 'Bash' | 'Fetch'
  /** Called before the answer to a request of the turn, counted from 0. */
  onRequest?: (n: number) => void
}

async function setup(open: () => SessionStore, over: { usage?: boolean; compact?: Partial<CompactPolicy>; queue?: string[] } = {}) {
  const store = open()
  const session: SessionRecord = {
    id: `turn-${crypto.randomUUID()}`, createdAt: 1, updatedAt: 1, cwd: temp(), model: 'dummy', permissionMode: 'default',
    compactGeneration: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, funding: 'byok',
  }
  await store.createSession(session)
  const requests: ProviderRequest[] = []
  let plan: Turn = {}
  let step = 0
  let calls = 0
  const provider: Provider = {
    id: 'fake', apiMode: 'openai_compat', profile: () => model,
    async *stream(request) {
      const size = estimateTokens(request.messages)
      if (size + model.reserveOutputTokens > model.contextWindow) {
        throw Object.assign(new Error(`prompt is too long: ${size}`), { status: 400, retryable: false })
      }
      requests.push(request)
      plan.onRequest?.(step)
      const round = plan.rounds?.[step]
      step += 1
      if (round) for (const chars of round) yield { type: 'tool_call', id: `c${calls += 1}`, name: plan.tool ?? 'Fetch', input: { chars, calls } }
      else yield { type: 'text_delta', text: 'done' }
      if (over.usage !== false) yield { type: 'usage', usage: { input: size, output: 10, cacheRead: 0, cacheWrite: 0 } }
      yield { type: 'stop', reason: round ? 'tool_use' : 'end' }
    },
  }
  const start = (record: SessionRecord, messages: Message[]): Promise<SessionEngine> => createSessionEngine({
    session: record, messages, provider, store, tools: [output('Bash'), output('Fetch')], model, maxRounds: 200, bare: true,
    compact: { ...defaultCompactPolicy(), ...over.compact },
    drainQueued: () => over.queue?.shift(),
    askUser: async () => 'allow',
  })
  const t = {
    store, requests,
    engine: await start(session, []),
    async turn(text: string, next: Turn = {}): Promise<{ end: RoundEnd; compactions: number; requests: ProviderRequest[] }> {
      plan = next
      step = 0
      const first = requests.length
      let compactions = 0
      const stream = t.engine.submitMessage(text)
      while (true) {
        const item: IteratorResult<StreamEvent, RoundEnd> = await stream.next()
        if (item.done) return { end: item.value, compactions, requests: requests.slice(first) }
        if (item.value.type === 'compact') compactions += 1
      }
    },
    rows: async () => (await store.loadSession(session.id)).messages,
    async resume() {
      const loaded = await store.loadSession(session.id)
      t.engine = await start(loaded.session, loaded.messages)
    },
  }
  return t
}

const rounds = (n: number, chars: number): number[][] => Array.from({ length: n }, () => [chars])

for (const [name, open] of stores) {
  describe(`a few large rows on the ${name} store`, () => {
    for (const usage of [true, false]) {
      test(`large results do not end every turn, ${usage ? 'with' : 'without'} reported usage`, async () => {
        const t = await setup(open, { usage })
        for (let i = 0; i < 5; i++) {
          const { end, compactions } = await t.turn(`go ${i}`, { rounds: rounds(4, 39_000) })
          expect([i, end.reason]).toEqual([i, 'completed'])
          expect(compactions).toBeGreaterThan(0)
        }
      })
    }

    for (const usage of [true, false]) {
      test(`large results after a short chat do not end the turn, ${usage ? 'with' : 'without'} reported usage`, async () => {
        const t = await setup(open, { usage })
        // Cutting only the chat frees something, but not enough.
        for (let i = 0; i < 6; i++) await t.turn(`chat ${i}`)
        for (let i = 0; i < 3; i++) {
          const { end } = await t.turn(`go ${i}`, { rounds: rounds(5, 36_000), tool: 'Fetch' })
          expect([i, end.reason]).toEqual([i, 'completed'])
        }
      })
    }

    test('one row more than the protected ones does not end the turn', async () => {
      const t = await setup(open, { usage: false, compact: { protectLastMessages: 6 } })
      // Before the fourth request, the prompt is the only row that is not protected.
      const { end, compactions } = await t.turn(`port the parser ${'detail '.repeat(300)}`, { rounds: [[100], [54_000], [66_000]] })
      expect([end.reason, compactions]).toEqual(['completed', 1])
    })

    test('/compact keeps the last exchange, and does nothing when that is all there is', async () => {
      const t = await setup(open)
      await t.turn('first')
      const before = await t.rows()
      await t.engine.compactNow()
      expect(await t.rows()).toEqual(before)
      await t.turn('second')
      await t.engine.compactNow()
      expect((await t.rows()).map(row)).toEqual([
        'user: first', 'assistant: (continuing from the summary above)', 'user: second', 'assistant: done',
      ])
      const compacted = await t.rows()
      await t.engine.compactNow()
      expect(await t.rows()).toEqual(compacted)
      expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'second' })
    })
  })

  describe(`the words of the user on the ${name} store`, () => {
    for (const llmSummarize of [false, true]) {
      test(`the current prompt is in every request, ${llmSummarize ? 'model' : 'mechanical'} summaries`, async () => {
        const t = await setup(open, { compact: { llmSummarize, protectLastMessages: 6 } })
        for (let i = 0; i < 4; i++) await t.turn(`earlier question ${i}`)
        const task = `PORT THE PARSER\n${'detail '.repeat(300)}END OF TASK`
        const isTurn = (request: ProviderRequest) => request.tools.length > 0
        for (const text of [task, `${task} AGAIN`]) {
          const { end, compactions, requests } = await t.turn(text, { rounds: rounds(40, 6_000) })
          expect(end.reason).toBe('completed')
          expect(compactions).toBeGreaterThan(2)
          expect(requests.filter(isTurn).filter((request) => !sent(request).includes(text))).toEqual([])
        }
        // The prompt of the turn before is not carried along.
        expect(sent(t.requests.at(-1)!).split('END OF TASK')).toHaveLength(2)
        const live = sent(t.requests.at(-1)!)
        await t.resume()
        await t.turn('next')
        expect(sent(t.requests.at(-1)!)).toStartWith(live)
      })
    }

    test('a very long prompt is cut once, with a note', async () => {
      const t = await setup(open, { compact: { protectLastMessages: 4 } })
      const { end, compactions, requests } = await t.turn(`BEGIN ${'p'.repeat(30_000)} FINISH`, { rounds: rounds(20, 6_000) })
      expect(end.reason).toBe('completed')
      expect(compactions).toBeGreaterThan(1)
      const last = sent(requests.at(-1)!)
      expect(last).toContain(`BEGIN ${'p'.repeat(19_994)}\n[cut: this request had 30013 characters]`)
      expect(last).not.toContain('p'.repeat(19_995))
      expect(last.split('[cut:')).toHaveLength(2)
    })

    test('steering and a queued prompt are rows of their own after all results, and outlive them', async () => {
      const queue: string[] = []
      const t = await setup(open, { queue, compact: { protectLastMessages: 4 } })
      const { end, requests } = await t.turn('go', {
        tool: 'Bash',
        rounds: [[10, 10], ...rounds(14, 6_000)],
        onRequest: (n) => {
          if (n !== 0) return
          queue.push('ALSO CHECK THE DOCS')
          t.engine.enqueueSteer('NEVER TOUCH PROD')
        },
      })
      expect(end.reason).toBe('completed')
      expect(requests[1]?.messages.map((msg) => msg.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user'])
      expect(requests.slice(1).filter((request) => !/ALSO CHECK THE DOCS[^]*NEVER TOUCH PROD/.test(sent(request)))).toEqual([])
      expect(sent(requests.at(-1)!)).toContain('[cleared Bash output]')
    })

    test('steering is stored as text of the user', async () => {
      const t = await setup(open, { queue: ['queued text'] })
      await t.turn('go', { rounds: [[10, 10]], onRequest: (n) => n === 0 && t.engine.enqueueSteer('steered text') })
      expect((await t.rows()).map(row)).toEqual([
        'user: go', 'assistant: ', 'tool: out xxxxxxxxxx', 'tool: out xxxxxxxxxx', 'steer: queued text', 'steer: steered text', 'assistant: done',
      ])
      expect(mechanicalSummary(await t.rows())).toBe('go\nqueued text\nsteered text')
      expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'go' })
    })
  })
}

describe('an earlier summary', () => {
  const summary = (text: string): Message => ({
    id: 's', role: 'user', blocks: [{ type: 'text', text, summary: true }], createdAt: 1,
  })
  const span = (text: string): Message[] => [
    summary(text), { id: 'u', role: 'user', blocks: [{ type: 'text', text: 'p'.repeat(2_000) }], createdAt: 2 },
  ]

  test('is given to the next one whole', async () => {
    let seen = ''
    const provider: Provider = {
      id: 'fake', apiMode: 'openai_compat', profile: () => model,
      async *stream(request) {
        seen = sent(request)
        yield { type: 'text_delta', text: 'ok' }
      },
    }
    const text = `${'fact '.repeat(1_500)}UNFINISHED: step 7`
    await compactSummary(span(text), { ...defaultCompactPolicy(), llmSummarize: true }, provider, model, new AbortController().signal)
    expect(seen).toContain(text)
    expect(seen).not.toContain('p'.repeat(801))
    expect(mechanicalSummary(span(text))).toStartWith(`${text}\n`)
  })

  test('loses the lines of tools before the words of the user', () => {
    const long = (n: number): string => `bun test packages/core/src/some/long/path/number-${n}.test.ts --timeout 20000 --bail && echo finished ${n}`
    const messages: Message[] = []
    const say = (text: string) => messages.push({ id: text, role: 'user', blocks: [{ type: 'text', text }], createdAt: 1 })
    const use = (name: string, input: object) =>
      messages.push({ id: 'a', role: 'assistant', blocks: [{ type: 'tool_use', id: 'c', name, input }], createdAt: 1 })
    say('GOAL port the parser')
    for (let i = 0; i < 90; i++) {
      if (i === 45) say('Read the notes first.\nkeep prod safe')
      use('Bash', { command: i === 20 ? `cat <<EOF\nscript line\nEOF` : long(i) })
      use('mcp__docs__find', { path: `docs/${i}.md` })
    }
    // The summary of a summary, as in a session with many compactions.
    let text = mechanicalSummary(messages)
    for (let i = 0; i < 3; i++) text = mechanicalSummary([summary(text), ...messages.slice(-2)])
    expect(text).toContain('GOAL port the parser')
    expect(text).toContain('Read the notes first.\nkeep prod safe')
    expect(text).toContain(`Bash ${long(89)}`)
    expect(text).not.toContain(`Bash ${long(0)}`)
    expect(text).not.toContain('script line')
    expect(text.split('\n').filter((line) => line === '[...]')).toHaveLength(1)
    expect(text.length).toBeLessThan(9_000)
  })

  test('keeps words of the user that look like the line of a tool', () => {
    const words = ['Bash scripts must stay POSIX', 'Grep before you edit', 'Write tests', 'Read docs/style.md', 'mcp__github is off limits']
    const said: Message = { id: 'u', role: 'user', blocks: [{ type: 'text', text: `Rules:\n${words.join('\n')}\nBe brief` }], createdAt: 1 }
    const work = Array.from({ length: 80 }, (_, i): Message => ({
      id: `a${i}`, role: 'assistant', blocks: [{ type: 'tool_use', id: `c${i}`, name: 'Bash', input: { command: `run ${i} ${'x'.repeat(120)}` } }], createdAt: 2,
    }))
    let text = mechanicalSummary([said, ...work])
    for (let i = 0; i < 3; i++) text = mechanicalSummary([summary(text), ...work.slice(-2)])
    expect(text).toStartWith(['Rules:', ...words.map((line) => `User: ${line}`), 'Be brief', '[...]', 'Bash run '].join('\n'))
  })

  test('is at most 8,000 characters, and keeps its beginning and its end', () => {
    const text = `GOAL ${'x'.repeat(20_000)} LATEST`
    const [first = ''] = mechanicalSummary(span(text)).split('\nppp')
    expect(first.length).toBeLessThanOrEqual(8_000)
    expect(first).toStartWith('GOAL ')
    expect(first).toEndWith(' LATEST')
  })
})
