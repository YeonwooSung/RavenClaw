import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../session/memory-store'
import { createSqliteStore } from '../session/sqlite-store'
import type {
  CompactPolicy,
  Message,
  ModelProfile,
  Provider,
  ProviderChunk,
  ProviderRequest,
  SessionEngine,
  SessionEngineOptions,
  SessionRecord,
  SessionStore,
  Tool,
} from '../types'
import { GRACE_NOTICE } from './budget'
import { createSessionEngine } from './session-engine'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'raven-turns-'))
  dirs.push(dir)
  return dir
}

const stores: Array<[string, () => SessionStore]> = [
  ['memory', () => createMemoryStore()],
  ['sqlite', () => createSqliteStore(join(temp(), 'state.db'))],
]

const model: ModelProfile = {
  id: 'dummy',
  contextWindow: 32_000,
  // Nothing to escalate to, so a truncated reply is nudged at once.
  reserveOutputTokens: 31_500,
  inputUsdPerMTok: 0,
  outputUsdPerMTok: 0,
  cacheReadUsdPerMTok: 0,
  cacheWriteUsdPerMTok: 0,
  supportsThinking: true,
}

const say = (text: string, reason = 'end'): ProviderChunk[] => [
  { type: 'text_delta', text },
  { type: 'stop', reason },
]
const think = (text: string): ProviderChunk[] => [
  { type: 'thinking_delta', text },
  { type: 'stop', reason: 'end' },
]
const call = (id: string, name = 'Edit'): ProviderChunk[] => [
  { type: 'tool_call', id, name, input: { path: `${id}.ts` } },
  { type: 'stop', reason: 'tool_use' },
]
const empty: ProviderChunk[] = [{ type: 'stop', reason: 'end' }]

const edit: Tool = {
  name: 'Edit',
  description: 'edit',
  inputSchema: { type: 'object' },
  parse: (input: unknown) => ({ ok: true as const, value: input }),
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  async checkPermissions() {
    return { behavior: 'allow' as const, reason: 'mode' as const }
  },
  async execute() {
    return 'edited'
  },
}

/** One line per message: role, then its blocks. */
function wire(messages: Message[] | undefined): string[] {
  return (messages ?? []).map((msg) => {
    const parts = (msg.blocks as Array<{ type: string; text?: string; id?: string }>).map((block) => {
      if (block.type === 'text') return block.text
      if (block.type === 'thinking') return `<${block.text}>`
      return `[${block.id ?? block.type}]`
    })
    return `${msg.role}: ${parts.join('|')}`
  })
}

interface Harness {
  store: SessionStore
  session: SessionRecord
  engine: SessionEngine
  requests: ProviderRequest[]
}

const compactPolicy: CompactPolicy = {
  enabled: false,
  autoCompactBuffer: 13_000,
  blockingBufferWhenManual: 0,
  protectLastMessages: 2,
  keepRecentFiles: 5,
  maxCharsPerRestoredFile: 5_000,
  maxCharsRestoredFilesTotal: 50_000,
  maxCharsPerRestoredSkill: 5_000,
  maxCharsRestoredSkillsTotal: 25_000,
  maxConsecutiveFailures: 3,
  llmSummarize: false,
}

let seq = 0

async function setup(
  open: () => SessionStore,
  scripts: ProviderChunk[][],
  over: Partial<SessionEngineOptions> = {},
  onRequest?: (n: number, engine: SessionEngine) => void,
  cwd = temp(),
): Promise<Harness> {
  seq += 1
  const session: SessionRecord = {
    id: `turns_${seq}`,
    createdAt: 1,
    updatedAt: 1,
    cwd,
    model: 'dummy',
    permissionMode: 'default',
    compactGeneration: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    funding: 'byok',
  }
  const store = open()
  await store.createSession(session)
  for (const msg of over.messages ?? []) {
    if (msg.role === 'user') await store.persistUser(session.id, msg)
    else if (msg.role === 'tool') await store.persistToolResults(session.id, [msg])
    else if (msg.blocks.some((block) => block.type === 'tool_use')) await store.persistToolCalls(session.id, msg)
    else await store.persistAssistant(session.id, msg)
  }
  const requests: ProviderRequest[] = []
  const queue = [...scripts]
  let engine: SessionEngine
  const provider: Provider = {
    id: 'fake',
    apiMode: 'openai_compat',
    profile: () => model,
    async *stream(req) {
      requests.push(structuredClone(req))
      onRequest?.(requests.length, engine)
      yield* queue.shift() ?? say('ok')
    },
  }
  engine = await createSessionEngine({
    session,
    projectTrust: { root: session.cwd, trusted: true },
    provider,
    store,
    tools: [edit],
    compact: compactPolicy,
    model,
    maxRounds: 40,
    askUser: async () => 'deny',
    ...over,
  })
  return { store, session, engine, requests }
}

async function run(engine: SessionEngine, text: string) {
  const gen = engine.submitMessage(text)
  while (true) {
    const next = await gen.next()
    if (next.done) return next.value
  }
}

const TRUNCATED = 'Your previous reply was cut off. Continue from where you left off. Do not recap.'
const THINKING = 'Continue with visible text; do not recap.'
const EMPTY =
  'Your previous reply was empty. Continue the task. Use tools if you need information. Do not apologize.'
const SCHEMA =
  'Call StructuredOutput now with the final object that matches the required JSON schema. Do not answer in prose.'

const text = (id: string, role: 'user' | 'assistant', body: string): Message => ({
  id,
  role,
  blocks: [{ type: 'text', text: body }],
  createdAt: 1,
})

/** An earlier turn whose rows no later hint may touch. */
const earlier = (): Message[] => [
  text('p1', 'user', 'earlier'),
  { id: 'p2', role: 'assistant', blocks: [{ type: 'tool_use', id: 'old', name: 'Edit', input: {} }], createdAt: 2 },
  { id: 'p3', role: 'tool', toolUseId: 'old', ok: true, blocks: [{ type: 'text', text: 'old result' }], createdAt: 3 },
  text('p4', 'assistant', 'earlier reply'),
]
const EARLIER = ['user: earlier', 'assistant: [old]', 'tool: old result', 'assistant: earlier reply']

const VERIFY =
  'Code changed this turn but no test or lint command ran successfully after the latest edit. Run a relevant project check in the foreground or explain why verification is unavailable.'

function stopHook(): string {
  const cwd = temp()
  mkdirSync(join(cwd, '.ravenclaw'))
  writeFileSync(
    join(cwd, '.ravenclaw', 'hooks.json'),
    JSON.stringify({ Stop: [{ command: `printf '%s' '{"message":"check the docs"}'` }] }),
  )
  return cwd
}

const nudges: Array<{
  name: string
  scripts: ProviderChunk[][]
  over?: Partial<SessionEngineOptions>
  cwd?: () => string
  /** What the last request holds after the prompt. */
  added: string[]
}> = [
  {
    name: 'truncation',
    scripts: [say('half', 'max_tokens'), say('rest')],
    added: ['assistant: half', `user: ${TRUNCATED}`],
  },
  {
    name: 'thinking only',
    scripts: [think('plan'), say('visible')],
    added: ['assistant: <plan>', `user: ${THINKING}`],
  },
  {
    name: 'structured output',
    scripts: [say('prose'), say('more prose'), say('done')],
    over: { jsonSchema: { type: 'object' } },
    added: ['assistant: prose', `user: ${SCHEMA}`, 'assistant: more prose', `user: ${SCHEMA}`],
  },
  {
    name: 'empty reply after a tool result',
    scripts: [call('e1'), empty, say('done')],
    added: ['assistant: [e1]', 'tool: edited', `user: ${EMPTY}`],
  },
  {
    name: 'truncated reply without text after a tool result',
    scripts: [call('e1'), [{ type: 'stop', reason: 'max_tokens' }], say('done')],
    added: ['assistant: [e1]', 'tool: edited', `user: ${TRUNCATED}`],
  },
  {
    name: 'verify on stop',
    scripts: [call('e1'), say('done'), say('skipped'), say('end')],
    over: { verifyOnStop: true },
    added: ['assistant: [e1]', 'tool: edited', 'assistant: done', `user: ${VERIFY}`, 'assistant: skipped', `user: ${VERIFY}`],
  },
  {
    name: 'Stop hook',
    scripts: [say('done'), say('really done')],
    cwd: stopHook,
    added: ['assistant: done', 'user: check the docs'],
  },
]

for (const [storeName, open] of stores) {
  describe(`hints and the request (${storeName})`, () => {
    for (const nudge of nudges) {
      test(`${nudge.name} nudge is its own last user message and is not user input`, async () => {
        const messages = earlier()
        const t = await setup(open, nudge.scripts, { messages, ...nudge.over }, undefined, nudge.cwd?.())
        await run(t.engine, 'go')
        expect(t.requests).toHaveLength(nudge.scripts.length)
        const sent = t.requests.map((req) => wire(req.messages))
        expect(sent.at(-1)).toEqual([...EARLIER, 'user: go', ...nudge.added])
        // What was already sent never changes, so a cached prefix stays valid.
        for (let i = 1; i < sent.length; i++) {
          expect(sent[i]?.slice(0, sent[i - 1]?.length)).toEqual(sent[i - 1])
        }

        const loaded = await t.store.loadSession(t.session.id)
        const reply = (nudge.scripts.at(-1)?.[0] as { text: string }).text
        expect(wire(loaded.messages)).toEqual([...EARLIER, 'user: go', ...nudge.added, `assistant: ${reply}`])
        expect(loaded.session.title).toBe('go')
        for (const reload of [true, false]) {
          const engine = reload
            ? (await setup(createMemoryStore, [], { messages: loaded.messages })).engine
            : t.engine
          expect(await engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'go' })
        }
        expect(wire(await t.store.loadMessages?.(t.session.id))).toEqual(EARLIER)
      })
    }

    test('an empty reply right after the prompt adds to that turn on the wire but not to the prompt', async () => {
      const t = await setup(open, [empty, say('hello')], { messages: earlier() })
      await run(t.engine, 'go')
      expect(wire(t.requests[1]?.messages)).toEqual([...EARLIER, `user: go|\n\n${EMPTY}`])
      const loaded = await t.store.loadSession(t.session.id)
      expect(wire(loaded.messages)).toEqual([...EARLIER, 'user: go', `user: ${EMPTY}`, 'assistant: hello'])
      expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'go' })
      expect(wire(await t.store.loadMessages?.(t.session.id))).toEqual(EARLIER)
    })

    test('a prompt after a turn that ended on a nudge stays separate from it', async () => {
      const t = await setup(open, [say('half', 'max_tokens')], {}, (n, engine) => {
        if (n === 2) engine.abort('cancel')
      })
      await run(t.engine, 'one')
      await run(t.engine, 'two')
      expect(wire(t.requests[2]?.messages)).toEqual([
        'user: one',
        'assistant: half',
        `user: ${TRUNCATED}|\n\ntwo`,
      ])
      expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'two' })
      expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'one' })
      expect(await t.store.loadMessages?.(t.session.id)).toEqual([])
    })

    test('steering before the first request leaves older rows alone and stays part of the turn', async () => {
      const t = await setup(open, [say('ok')], { messages: earlier() })
      t.engine.enqueueSteer('use tabs')
      await run(t.engine, 'go')
      expect(wire(t.requests[0]?.messages)).toEqual([...EARLIER, 'user: go|\n\nuse tabs'])
      expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'go' })
      expect(wire(await t.store.loadMessages?.(t.session.id))).toEqual(EARLIER)
    })

    test('the memory and learn reminders follow the prompt, are not saved and keep their place', async () => {
      const scripts = Array.from({ length: 10 }, (_, i) => call(`c${i}`))
      const t = await setup(open, [...scripts, say('long'), call('d'), say('b'), say('c')], { messages: earlier() })
      await run(t.engine, 'a')
      const first = wire(t.requests.at(-1)?.messages)
      await run(t.engine, 'b')
      const second = wire(t.requests.at(-1)?.messages)
      expect(second).toEqual([
        ...first, 'assistant: long', 'user: b|\n\nconsider /learn', 'assistant: [d]', 'tool: edited',
      ])
      await run(t.engine, 'c')
      expect(wire(t.requests.at(-1)?.messages)).toEqual([...second, 'assistant: b', 'user: c'])
      for (let i = 4; i <= 10; i++) await run(t.engine, `turn ${i}`)
      expect(wire(t.requests.at(-1)?.messages).at(-1)).toBe('user: turn 10|\n\nconsider Memory')
      expect(JSON.stringify(await t.store.loadMessages?.(t.session.id))).not.toContain('consider')
      expect(await t.engine.rewindLast()).toMatchObject({ droppedText: 'turn 10', notice: 'dropped 2 messages' })
    })

    test('a prompt after a turn without a reply is added to it and changes nothing that was sent', async () => {
      const png = { type: 'image' as const, mediaType: 'image/png', data: 'iVBORw0KGgo=' }
      const requests: ProviderRequest[] = []
      const provider: Provider = {
        id: 'fake',
        apiMode: 'openai_compat',
        profile: () => model,
        async *stream(req) {
          requests.push(structuredClone(req))
          if (requests.length === 1) throw new Error('bad request')
          yield* say('ok')
        },
      }
      const { engine } = await setup(open, [], { provider })
      const first = engine.submitMessage({ text: 'look', images: [{ mediaType: png.mediaType, data: png.data }] })
      while (!(await first.next()).done);
      await run(engine, 'again')
      expect(requests[0]?.messages.map((msg) => msg.blocks)).toEqual([[{ type: 'text', text: 'look' }, png]])
      expect(requests[1]?.messages.map((msg) => msg.blocks)).toEqual([
        [{ type: 'text', text: 'look' }, png, { type: 'text', text: '\n\nagain' }],
      ])
    })

    test('steering after a long result is sent whole, and the result is cut as without it', async () => {
      const steer = `use tabs ${'and spaces '.repeat(100)}end`
      for (const size of [150_000, 99_999]) {
        const long: Tool = { ...edit, execute: async () => 'r'.repeat(size) }
        const sent = async (text?: string) => {
          const t = await setup(open, [call('e1'), call('e2'), say('done')], {
            tools: [long], compact: { ...compactPolicy, enabled: true }, model: { ...model, contextWindow: 1_000_000 },
          }, (n, engine) => {
            if (n === 1 && text) engine.enqueueSteer(text)
          })
          await run(t.engine, 'go')
          return { requests: t.requests.map((req) => wire(req.messages)), stored: wire(await t.store.loadMessages?.(t.session.id)) }
        }
        const plain = await sent()
        const steered = await sent(steer)
        expect(steered.requests[1]).toEqual([...(plain.requests[1] ?? []), `user: ${steer}`])
        expect(steered.requests[2]?.slice(0, 4)).toEqual(steered.requests[1])
        expect(steered.stored[2]).toBe(`tool: ${'r'.repeat(size)}`)
      }
    })

    test('the notice about blocked calls is saved and stays in later requests', async () => {
      const unknown = (id: string) => call(id, 'NoSuchTool')
      const t = await setup(open, [unknown('n1'), unknown('n2'), call('e1'), call('e2'), say('done')])
      await run(t.engine, 'go')
      await run(t.engine, 'next')
      const sent = t.requests.map((req) => wire(req.messages))
      expect(sent[1]?.at(-1)).not.toContain('Several tool attempts were blocked')
      expect(sent[2]?.at(-1)).toContain('\nSeveral tool attempts were blocked')
      for (let i = 1; i < sent.length; i++) expect(sent[i]?.slice(0, sent[i - 1]?.length)).toEqual(sent[i - 1])
      const stored = wire(await t.store.loadMessages?.(t.session.id))
      expect(stored.filter((row) => row.includes('Several tool attempts were blocked'))).toEqual([sent[2]?.at(-1)])
    })

    test('a history that begins with a reply is sent after a user message', async () => {
      const t = await setup(open, [say('ok')], { messages: earlier().slice(1) })
      await run(t.engine, 'go')
      expect(wire(t.requests[0]?.messages)).toEqual([
        'user: (earlier conversation omitted)', ...EARLIER.slice(1), 'user: go',
      ])
      expect(wire(await t.store.loadMessages?.(t.session.id))[0]).toBe('assistant: [old]')
    })

    test('the final round without tools ends with the notice in the last tool result', async () => {
      const t = await setup(open, [call('g'), say('end')], { maxRounds: 1 })
      await run(t.engine, 'go')
      expect(wire(t.requests[1]?.messages)).toEqual(['user: go', 'assistant: [g]', `tool: edited\n${GRACE_NOTICE}`])
    })

    for (const llmSummarize of [false, true]) {
      test(`after compaction the conversation starts with the user (model summary: ${llmSummarize})`, async () => {
        const chat = [1, 2].flatMap((n) => [text(`u${n}`, 'user', `ask ${n}`), text(`a${n}`, 'assistant', `reply ${n}`)])
        for (const protectLastMessages of [1, 2]) {
          const t = await setup(open, llmSummarize ? [say('SUMMARY')] : [], {
            messages: structuredClone(chat),
            compact: { ...compactPolicy, llmSummarize, protectLastMessages },
          })
          await t.engine.compactNow()
          await run(t.engine, 'next')
          const sent = t.requests.at(-1)?.messages ?? []
          expect(sent[0]?.role).toBe('user')
          expect(wire(sent)[0]).toContain(llmSummarize ? 'SUMMARY' : 'ask 1')
          expect(sent.map((msg) => msg.role)).toEqual(
            sent.map((_, i) => (i % 2 === 0 ? 'user' : 'assistant')),
          )
          expect((await t.store.loadMessages?.(t.session.id))?.[0]?.role).toBe('user')
          expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'next' })
        }
      })
    }
  })
}
