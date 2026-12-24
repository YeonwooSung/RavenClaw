import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { maybeCompact, type LoopState } from '../loop/phases'
import { midTurnKind } from '../loop/repair'
import { createSessionEngine } from '../loop/session-engine'
import { setSkillDisabled } from '../skills/disable'
import { Verification } from '../loop/verification'
import { createMemoryStore } from '../session/memory-store'
import { rebuildMessagesFts } from '../session/search'
import { createSqliteStore, sqliteStoreDatabase } from '../session/sqlite-store'
import type {
  CompactPolicy,
  Message,
  ModelProfile,
  Provider,
  ProviderChunk,
  ProviderRequest,
  RoundEnd,
  SessionEngine,
  SessionRecord,
  SessionStore,
  StreamEvent,
  Tool,
} from '../types'
import { defaultCompactPolicy } from './policy'
import { runAutocompact } from './prune'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'raven-notes-'))
  dirs.push(dir)
  return dir
}

const stores: Array<[string, () => SessionStore]> = [
  ['memory', () => createMemoryStore()],
  ['sqlite', () => createSqliteStore(join(temp(), 'state.db'))],
]

const model: ModelProfile = {
  id: 'dummy',
  contextWindow: 200_000,
  reserveOutputTokens: 20_000,
  inputUsdPerMTok: 0,
  outputUsdPerMTok: 0,
  cacheReadUsdPerMTok: 0,
  cacheWriteUsdPerMTok: 0,
  supportsThinking: false,
}

const todos = [{ id: 't1', text: 'ship it', status: 'pending' as const }]
const NOTES = 'Todos:\n- [pending] ship it'

function policy(protectLastMessages: number): CompactPolicy {
  return { ...defaultCompactPolicy(), enabled: false, llmSummarize: false, protectLastMessages }
}

function sessionOf(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 's1',
    createdAt: 1,
    updatedAt: 1,
    cwd: temp(),
    model: 'dummy',
    permissionMode: 'default',
    compactGeneration: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    funding: 'byok',
    todos,
    ...over,
  }
}

const say = (id: string, role: 'user' | 'assistant', text: string): Message => ({
  id, role, blocks: [{ type: 'text', text }], createdAt: 1,
})
const use = (id: string, callId: string): Message => ({
  id, role: 'assistant', blocks: [{ type: 'tool_use', id: callId, name: 'Echo', input: {} }], createdAt: 1,
})
const result = (id: string, callId: string): Message => ({
  id, role: 'tool', toolUseId: callId, ok: true, blocks: [{ type: 'text', text: `result ${callId}` }], createdAt: 1,
})

async function save(store: SessionStore, messages: Message[]): Promise<void> {
  for (const msg of messages) {
    if (msg.role === 'user') await store.persistUser('s1', msg)
    else if (msg.role === 'tool') await store.persistToolResults('s1', [msg])
    else if (msg.blocks.some((block) => block.type === 'tool_use')) await store.persistToolCalls('s1', msg)
    else await store.persistAssistant('s1', msg)
  }
}

function addSkill(cwd: string, name: string): string {
  const dir = join(cwd, '.ravenclaw', 'skills', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\n---\nbody`)
  return dir
}

const textOf = (msg: Message | undefined): string =>
  (msg?.blocks ?? []).map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('')
const lines = (messages: Message[]): string[] =>
  messages.map((msg) => `${midTurnKind(msg) ?? msg.role}: ${textOf(msg)}`)
const noteCount = (messages: Message[]): number =>
  messages.filter((msg) => textOf(msg).includes(NOTES)).length

const chat = (n: number): Message[] => [say(`u${n}`, 'user', `ask ${n}`), say(`a${n}`, 'assistant', `reply ${n}`)]

for (const [name, open] of stores) {
  describe(`restored notes on the ${name} store`, () => {
    async function start(messages: Message[]) {
      const store = open()
      await store.createSession(sessionOf())
      await save(store, messages)
      let generation = 0
      return {
        store,
        stored: () => store.loadMessages!('s1'),
        compact: async (from: Message[], protect: number, items = todos) => {
          const out = await runAutocompact({
            messages: from, compact: policy(protect), model, store, sessionId: 's1', generation, summary: 'SUMMARY',
            todos: items,
          })
          generation = out.generation
          return out.messages
        },
      }
    }

    test('are stored as a hint after the last row, and never written into a prompt', async () => {
      for (const last of [say('p', 'user', 'go'), say('p', 'assistant', 'done')]) {
        const t = await start([...chat(1), last])
        const live = await t.compact([...chat(1), last], 1)
        expect(lines(live).slice(-2)).toEqual([`${last.role}: ${textOf(last)}`, `hint: ${NOTES}`])
        expect(await t.stored()).toEqual(live)
        expect((await t.store.loadSession('s1')).messages).toEqual(live)
      }
    })

    test('a later tail that starts at the notes row compacts, with one fresh copy', async () => {
      const t = await start([...chat(1), ...chat(2)])
      let live = await t.compact([...chat(1), ...chat(2)], 2)
      await save(t.store, chat(3))
      live = await t.compact([...live, ...chat(3)], 3, [{ ...todos[0]!, text: 'newer' }])
      expect(noteCount(live)).toBe(0)
      expect(lines(live)).toEqual([
        'user: SUMMARY', 'assistant: reply 2', 'user: ask 3', 'assistant: reply 3', 'hint: Todos:\n- [pending] newer',
      ])
      expect(await t.stored()).toEqual(live)
    })

    test('old notes inside or at the end of the tail are replaced, in the branch list too', async () => {
      const t = await start([...chat(1), ...chat(2)])
      let live = await t.compact([...chat(1), ...chat(2)], 2)
      const once = lines(live)
      live = await t.compact(live, 2)
      expect(lines(live)).toEqual(once)
      expect(await t.stored()).toEqual(live)
      await save(t.store, chat(3))
      live = await t.compact([...live, ...chat(3)], 4)
      expect(noteCount(live)).toBe(1)
      expect(lines(live).slice(2)).toEqual([
        'user: ask 2', 'assistant: reply 2', 'user: ask 3', 'assistant: reply 3', `hint: ${NOTES}`,
      ])
      expect(await t.stored()).toEqual(live)
      live = await t.compact(live, 4, [])
      expect(noteCount(live)).toBe(0)
      expect(await t.stored()).toEqual(live)
    })

    test('file and skill text survives compactions that follow each other', async () => {
      const cwd = temp()
      const read = (n: number, path: string): Message[] => {
        const callId = `r${n}`
        return [
          { id: `ra${n}`, role: 'assistant', blocks: [{ type: 'tool_use', id: callId, name: 'Read', input: { path } }], createdAt: 1 },
          {
            id: `rt${n}`, role: 'tool', toolUseId: callId, ok: true, createdAt: 1,
            blocks: [{ type: 'text', text: `${path} v${n}` }], readMtimeMs: statSync(join(cwd, path)).mtimeMs,
          },
        ]
      }
      const skill = (n: number, name: string): Message[] => [
        { id: `sa${n}`, role: 'assistant', blocks: [{ type: 'tool_use', id: `s${n}`, name: 'Skill', input: { name } }], createdAt: 1 },
        { id: `st${n}`, role: 'tool', toolUseId: `s${n}`, ok: true, blocks: [{ type: 'text', text: `${name} body ${n}` }], createdAt: 1 },
      ]
      for (const path of ['a.ts', 'b.ts', 'c.ts']) writeFileSync(join(cwd, path), path)
      for (const name of ['deploy', 'lint']) addSkill(cwd, name)
      const first = [
        say('u0', 'user', 'go'), ...read(1, 'a.ts'), ...read(2, 'b.ts'), ...read(3, 'c.ts'), ...skill(1, 'deploy'),
        ...skill(2, 'lint'), ...chat(1),
      ]
      const store = open()
      await store.createSession(sessionOf())
      await save(store, first)
      let generation = 0
      const compact = async (messages: Message[], over: Partial<CompactPolicy> = {}) => {
        const out = await runAutocompact({
          messages, compact: { ...policy(2), ...over }, model, store, sessionId: 's1', generation, summary: 'SUMMARY', cwd, todos,
        })
        generation = out.generation
        expect(await store.loadMessages!('s1')).toEqual(out.messages)
        return out.messages
      }
      const all = 'File c.ts:\nc.ts v3\n\nFile b.ts:\nb.ts v2\n\nFile a.ts:\na.ts v1\n\nSkill lint:\nlint body 2\n\nSkill deploy:\ndeploy body 1'
      let live = await compact(first)
      expect(textOf(live.at(-1))).toBe(`${all}\n\n${NOTES}`)
      for (let i = 0; i < 3; i++) live = await compact(live)
      expect(textOf(live.at(-1))).toBe(`${all}\n\n${NOTES}`)

      // a.ts was edited, by whatever means; b.ts was read again and is still in the conversation.
      utimesSync(join(cwd, 'a.ts'), 1, 1)
      const again = [say('u5', 'user', 'again'), ...read(4, 'b.ts'), ...skill(3, 'lint')]
      await save(store, again)
      live = await compact([...live, ...again], { protectLastMessages: 5 })
      expect(textOf(live.at(-1))).toBe(`File c.ts:\nc.ts v3\n\nSkill deploy:\ndeploy body 1\n\n${NOTES}`)
      // The new Read leaves the conversation and comes before the older text.
      await save(store, chat(6))
      live = await compact([...live, ...chat(6)], { keepRecentFiles: 1 })
      expect(textOf(live.at(-1))).toBe(
        `File b.ts:\nb.ts v4\n\nSkill lint:\nlint body 3\n\nSkill deploy:\ndeploy body 1\n\n${NOTES}`,
      )
      live = await compact(live, { maxCharsPerRestoredFile: 8, maxCharsRestoredSkillsTotal: 13 })
      expect(textOf(live.at(-1))).toBe(`File b.t\n\nSkill lint:\nl\n\n${NOTES}`)
    })

    test('notes stay out of search and of the branch tree, and do not block a compaction', async () => {
      const t = await start([...chat(1), ...chat(2)])
      let live = [...chat(1), ...chat(2)]
      for (let n = 3; n < 7; n++) {
        live = await t.compact(live, 2)
        await save(t.store, chat(n))
        live = [...live, ...chat(n)]
      }
      const nodes = await t.store.listBranchNodes('s1')
      expect(noteCount(nodes.map((node) => node.message))).toBe(0)
      const shown = new Set(nodes.map((node) => node.message.id))
      expect(nodes.filter((node) => node.parentId !== null && !shown.has(node.parentId))).toEqual([])
      const db = sqliteStoreDatabase(t.store)
      if (db) {
        expect(t.store.search?.('ship')).toEqual([])
        rebuildMessagesFts(db)
        expect(t.store.search?.('ship')).toEqual([])
        expect(t.store.search?.('reply')?.length).toBeGreaterThan(0)
      }
      // Going back to the reply before the notes leaves them aside, which is not a branch.
      live = await t.compact(live, 4)
      live = await t.store.branchAt('s1', 'a6')
      live = await t.compact(live, 2)
      expect(await t.stored()).toEqual(live)
    })

    test('a failed notes write keeps the compaction and leaves the notes out of both', async () => {
      const t = await start([...chat(1), ...chat(2)])
      const persistUser = t.store.persistUser
      t.store.persistUser = async () => {
        throw new Error('disk full')
      }
      let live = await t.compact([...chat(1), ...chat(2)], 2)
      expect(lines(live)).toHaveLength(4)
      expect(noteCount(live)).toBe(0)
      expect(await t.stored()).toEqual(live)
      t.store.persistUser = persistUser
      live = await t.compact(live, 2)
      expect(noteCount(live)).toBe(1)
      expect(await t.stored()).toEqual(live)
    })

    test('a tail that starts at a row the store does not know starts at the next one it knows', async () => {
      const unstored = say('x', 'user', 'unstored')
      const rows = [...chat(1), unstored, use('c', 'c1'), result('r', 'c1')]
      const t = await start(rows.filter((msg) => msg !== unstored))
      const live = await t.compact(rows, 3)
      expect(lines(live)).toEqual([
        'user: SUMMARY\n\nThe latest request of the user before this point, word for word:\nunstored',
        'assistant: [tool_use]', 'tool: result c1', `hint: ${NOTES}`,
      ])
      expect(await t.stored()).toEqual(live)
    })

    test('a tail of unknown rows only starts at the last known row before it', async () => {
      const t = await start([...chat(1), ...chat(2)])
      const live = await t.compact([...chat(1), ...chat(2), say('x', 'user', 'unstored')], 1)
      expect(lines(live).slice(0, 3)).toEqual(['user: SUMMARY', 'assistant: reply 2', 'user: unstored'])
      expect((await t.stored()).map((msg) => msg.id)).toEqual(live.filter((msg) => msg.id !== 'x').map((msg) => msg.id))
    })

    test('history the store never had is summarised, not refused', async () => {
      const t = await start(chat(3))
      const live = await t.compact([...chat(1), ...chat(2), ...chat(3)], 4)
      expect(lines(live).slice(2)).toEqual(['user: ask 3', 'assistant: reply 3', `hint: ${NOTES}`])
      expect(await t.stored()).toEqual(live)
    })

    test('notes never come between a tool call and its late result', async () => {
      const t = await start([...chat(1), say('u', 'user', 'go'), use('c', 'c1')])
      const live = await t.compact([...chat(1), say('u', 'user', 'go'), use('c', 'c1')], 2)
      expect(await t.stored()).toEqual(live)
      await t.store.persistToolResults('s1', [result('r', 'c1') as Extract<Message, { role: 'tool' }>])
      expect((await t.store.loadSession('s1')).messages.at(-1)).toMatchObject({ id: 'r', ok: true })
    })

    test('the store refuses to drop a row that is not after the boundary', async () => {
      const t = await start([...chat(1), ...chat(2)])
      for (const id of ['u1', 'u2', 'missing']) {
        await expect(
          t.store.spliceCompactPath('s1', {
            generation: 1, summaryText: 's', inserted: [say('s', 'user', 's')], boundaryId: 'u2', dropIds: [id],
          }),
        ).rejects.toThrow('compact can only drop rows after the boundary')
      }
      expect(await t.stored()).toHaveLength(4)
    })
  })

  describe(`compaction in a session on the ${name} store`, () => {
    const echo: Tool = {
      name: 'Echo',
      description: 'echo',
      inputSchema: { type: 'object' },
      parse: (value: unknown) => ({ ok: true as const, value }),
      isConcurrencySafe: () => true,
      isReadOnly: () => true,
      checkPermissions: async () => ({ behavior: 'allow' as const, reason: 'mode' as const }),
      execute: async () => 'echoed',
    }

    async function setup(protect: number, onRequest?: (n: number, engine: SessionEngine) => Iterable<ProviderChunk> | undefined) {
      const store = open()
      const session = sessionOf()
      await store.createSession(session)
      const requests: ProviderRequest[] = []
      let engine: SessionEngine
      const provider: Provider = {
        id: 'fake',
        apiMode: 'openai_compat',
        profile: () => model,
        async *stream(req) {
          requests.push(structuredClone(req))
          yield* onRequest?.(requests.length, engine) ?? [
            { type: 'text_delta', text: `reply ${requests.length}` },
            { type: 'stop', reason: 'end' },
          ]
        },
      }
      const make = (record: SessionRecord, messages?: Message[]) => createSessionEngine({
        session: record, provider, store, tools: [echo], compact: policy(protect), model, maxRounds: 10,
        askUser: async () => 'deny', ...(messages ? { messages } : {}),
      })
      engine = await make(session)
      return { store, session, engine, requests, make, stored: () => store.loadMessages!(session.id) }
    }

    async function run(engine: SessionEngine, text: string): Promise<{ end: RoundEnd; events: StreamEvent[] }> {
      const events: StreamEvent[] = []
      const gen = engine.submitMessage(text)
      while (true) {
        const next = await gen.next()
        if (next.done) return { end: next.value, events }
        events.push(next.value)
      }
    }
    const warnings = (events: StreamEvent[]) =>
      events.flatMap((event) => (event.type === 'status' && event.level === 'warning' ? [event.message] : []))

    test('/compact works again right away and after one more turn', async () => {
      const t = await setup(3)
      for (const text of ['1', '2', '3']) await run(t.engine, text)
      await t.engine.compactNow()
      await t.engine.compactNow()
      expect(noteCount(await t.stored())).toBe(1)
      await run(t.engine, '4')
      await t.engine.compactNow()
      await run(t.engine, '5')
      expect(noteCount(await t.stored())).toBe(1)
      expect(t.requests.at(-1)?.messages[0]?.role).toBe('user')
      expect(t.requests.at(-1)?.messages.at(-1)?.role).toBe('user')
    })

    test('/compact does nothing after a cancelled first turn whose reply was not stored', async () => {
      const t = await setup(1, (n, engine) => (n > 1 ? undefined : (function* (): Generator<ProviderChunk> {
        yield { type: 'text_delta', text: 'partial' }
        engine.abort('cancel')
      })()))
      expect((await run(t.engine, '1')).end).toEqual({ reason: 'cancelled' })
      expect(lines(await t.stored())).toEqual(['user: 1'])
      await t.engine.compactNow()
      expect(t.engine.session.compactGeneration).toBe(0)
      expect((await run(t.engine, '2')).end).toEqual({ reason: 'completed' })
    })

    test('/compact during a turn runs after it and the turn completes', async () => {
      const t = await setup(3, (n, engine) => {
        if (n === 4) void engine.compactNow()
        return undefined
      })
      for (const text of ['1', '2', '3']) await run(t.engine, text)
      await t.engine.compactNow()
      expect(await run(t.engine, '4')).toMatchObject({ end: { reason: 'completed' } })
      expect(t.engine.session.compactGeneration).toBe(2)
      expect(noteCount(await t.stored())).toBe(1)
    })

    test('a /compact that fails after a turn is a notice of its own', async () => {
      const t = await setup(2, (n, engine) => {
        if (n >= 3) void engine.compactNow()
        return undefined
      })
      for (const text of ['1', '2']) await run(t.engine, text)
      const splice = t.store.spliceCompactPath
      t.store.spliceCompactPath = async () => {
        throw new Error('disk full')
      }
      const third = await run(t.engine, '3')
      expect(third.end).toEqual({ reason: 'completed' })
      expect(warnings(third.events)).toEqual(['compaction failed: disk full'])
      expect((await t.store.loadSession(t.session.id)).session.lastEnd).toEqual({ reason: 'completed' })

      // Nobody reads the events of a closed stream, so the next turn shows the notice.
      const gen = t.engine.submitMessage('4')
      while ((await gen.next()).value?.type !== 'text_delta') { /* wait for the reply */ }
      await gen.return({ reason: 'aborted' })
      t.store.spliceCompactPath = splice
      const fifth = await run(t.engine, '5')
      expect(warnings(fifth.events)).toEqual(['compaction failed: disk full'])
      expect(fifth.end).toEqual({ reason: 'completed' })
    })

    test('overflow recovery works when the tail starts at the notes', async () => {
      let overflowAt = 0
      const t = await setup(4, (n) => {
        if (n === overflowAt) throw Object.assign(new Error('prompt is too long'), { status: 413 })
        return undefined
      })
      for (const text of ['1', '2', '3']) await run(t.engine, text)
      await t.engine.compactNow()
      await run(t.engine, '4')
      overflowAt = 5
      // [notes, 4, reply, 5] is the protected tail here.
      expect((await run(t.engine, '5')).end).toEqual({ reason: 'completed' })
      const stored = await t.stored()
      expect(noteCount(stored)).toBe(1)
      expect(lines(stored).slice(-3)).toEqual(['user: 5', `hint: ${NOTES}`, 'assistant: reply 6'])
      expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: '5' })
      expect(noteCount(await t.stored())).toBe(0)
    })

    test('rewind after a compaction with notes goes back to prompts, live and resumed', async () => {
      const t = await setup(4)
      for (const text of ['1', '2', '3']) await run(t.engine, text)
      await t.engine.compactNow()
      const loaded = await t.store.loadSession(t.session.id)
      expect(loaded.messages[0]?.role).toBe('user')
      expect(lines(loaded.messages).at(-1)).toBe(`hint: ${NOTES}`)
      expect(loaded.session.title).toBe('1')
      const resumed = await t.make(loaded.session, loaded.messages)
      await run(resumed, '4')
      expect(t.requests.at(-1)?.messages.map((msg) => msg.role)).toEqual([
        'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user',
      ])
      expect(await resumed.rewindLast()).toMatchObject({ ok: true, droppedText: '4', notice: 'dropped 2 messages' })
      expect(await resumed.rewindLast()).toMatchObject({ ok: true, droppedText: '3' })
      expect(noteCount(await t.stored())).toBe(0)
      await run(resumed, '5')
      expect((await t.stored()).map(textOf).slice(-3)).toEqual(['reply 2', '5', 'reply 5'])
    })
  })
}

describe('what may be restored', () => {
  /** A project with two files and two skills, and a session whose rows are compacted step by step. */
  async function project() {
    const cwd = temp()
    for (const path of ['a.ts', 'b.ts']) writeFileSync(join(cwd, path), path)
    const store = createMemoryStore()
    await store.createSession(sessionOf({ cwd }))
    let id = 0
    let generation = 0
    let live: Message[] = []
    const call = (name: string, input: Record<string, unknown>, text: string, ok = true): Message[] => {
      id += 1
      const mtime = name === 'Read' && ok ? { readMtimeMs: statSync(join(cwd, String(input.path))).mtimeMs } : {}
      return [
        { id: `c${id}`, role: 'assistant', blocks: [{ type: 'tool_use', id: `t${id}`, name, input }], createdAt: 1 },
        { id: `r${id}`, role: 'tool', toolUseId: `t${id}`, ok, blocks: [{ type: 'text', text }], createdAt: 1, ...mtime },
      ]
    }
    const later = () => chat(1000 + (id += 1))
    /** Adds the rows, keeps `tail` rows and returns the notes. */
    const compact = async (rows: Message[], tail = 2): Promise<string> => {
      await save(store, rows)
      const out = await runAutocompact({
        messages: [...live, ...rows], compact: policy(tail), model, store, sessionId: 's1', generation,
        summary: 'SUMMARY', cwd, todos: [],
      })
      generation = out.generation
      live = out.messages
      const last = live.at(-1)
      return last?.role === 'user' && midTurnKind(last) === 'hint' ? textOf(last) : ''
    }
    return { cwd, store, call, later, compact }
  }

  test('not a carried file that a Read rule now denies', async () => {
    const t = await project()
    const rows = [...t.call('Read', { path: 'a.ts' }, 'A'), ...t.call('Read', { path: 'b.ts' }, 'B')]
    expect(await t.compact([...rows, ...t.later()])).toBe('File b.ts:\nB\n\nFile a.ts:\nA')
    mkdirSync(join(t.cwd, '.ravenclaw'), { recursive: true })
    const rule = (path: string, behavior: string) => ({ tool: 'Read', spec: { path }, behavior })
    writeFileSync(
      join(t.cwd, '.ravenclaw', 'permissions.json'), JSON.stringify([rule('b.ts', 'deny'), rule('a.ts', 'allow')]),
    )
    expect(await t.compact([])).toBe('File a.ts:\nA')
    await t.store.setPermissionRules('s1', [
      { id: 'r', sessionId: 's1', tool: 'Read', spec: { path: join(t.cwd, 'a.ts') }, behavior: 'deny' },
    ])
    expect(await t.compact([])).toBe('')
  })

  test('not a carried skill that is disabled or gone', async () => {
    const t = await project()
    const home = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = temp()
    try {
      const gone = addSkill(t.cwd, 'gone')
      for (const name of ['off', 'kept']) addSkill(t.cwd, name)
      const rows = [
        ...t.call('Skill', { name: 'gone' }, 'G'), ...t.call('Skill', { name: 'off' }, 'O'),
        ...t.call('Skill', { name: 'off', path: 'ref.md' }, 'R'), ...t.call('Skill', { name: 'kept', path: 'ref.md' }, 'K'),
      ]
      expect(await t.compact([...rows, ...t.later()])).toBe(
        'Skill kept/ref.md:\nK\n\nSkill off/ref.md:\nR\n\nSkill off:\nO\n\nSkill gone:\nG',
      )
      rmSync(gone, { recursive: true })
      setSkillDisabled('off', true)
      expect(await t.compact([])).toBe('Skill kept/ref.md:\nK')
    } finally {
      if (home === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = home
    }
  })

  for (const where of ['summarised', 'kept'] as const) {
    test(`a failed call that is ${where} neither becomes a note nor replaces one`, async () => {
      const t = await project()
      addSkill(t.cwd, 'deploy')
      const good = [...t.call('Read', { path: 'a.ts' }, 'A'), ...t.call('Skill', { name: 'deploy' }, 'D')]
      const failed = () => [
        ...t.call('Read', { path: 'a.ts' }, 'Read failed: no', false),
        ...t.call('Skill', { name: 'deploy' }, 'Skill failed: no', false),
        ...t.call('Skill', { name: 'nope' }, 'Skill failed: unknown skill: nope', false),
      ]
      const tail = where === 'kept' ? 6 : 2
      const end = () => (where === 'kept' ? [] : t.later())
      const both = 'File a.ts:\nA\n\nSkill deploy:\nD'
      expect(await t.compact([...good, ...failed(), ...end()], tail)).toBe(both)
      expect(await t.compact([...failed(), ...end()], tail)).toBe(both)
    })

    test(`a partial Read that is ${where} does not replace a full copy of an unchanged file`, async () => {
      const t = await project()
      const part = (text: string) => t.call('Read', { path: 'a.ts', offset: 2, limit: 1 }, text)
      const tail = 2
      const end = () => (where === 'kept' ? [] : t.later())
      expect(await t.compact([...t.call('Read', { path: 'a.ts' }, 'FULL'), ...part('P1'), ...end()], tail)).toBe('File a.ts:\nFULL')
      expect(await t.compact([...part('P2'), ...end()], tail)).toBe('File a.ts:\nFULL')
      // Once the file changed, only the new part is right.
      utimesSync(join(t.cwd, 'a.ts'), 5, 5)
      expect(await t.compact([...part('P3'), ...end()], tail)).toBe(where === 'kept' ? '' : 'File a.ts:\nP3')
      expect(await t.compact([...t.call('Read', { path: 'a.ts' }, 'NEW'), ...t.later()], tail)).toBe('File a.ts:\nNEW')
    })
  }

  test('not a file that was edited after its Read', async () => {
    const t = await project()
    const rows = [...t.call('Read', { path: 'a.ts' }, 'OLD'), ...t.call('Read', { path: 'b.ts' }, 'B')]
    writeFileSync(join(t.cwd, 'a.ts'), 'edited')
    utimesSync(join(t.cwd, 'a.ts'), 5, 5)
    rows.push(...t.call('Edit', { path: 'a.ts' }, 'Edited a.ts'), ...t.later())
    expect(await t.compact(rows)).toBe('File b.ts:\nB')
  })
})

test('an error that stops compaction is shown once per turn, without a stack trace', async () => {
  const store = createMemoryStore()
  await store.createSession(sessionOf())
  const messages = [say('u1', 'user', 'x'.repeat(200_000)), say('a1', 'assistant', 'ok'), ...chat(2)]
  await save(store, messages)
  let failure = 'disk full\n    at splice (/src/store.ts:1:1)'
  store.spliceCompactPath = async () => {
    throw new Error(failure)
  }
  const state = {
    turn: {
      id: 't', sessionId: 's1', messages, round: 1, maxRounds: 8, graceUsed: false, abort: new AbortController(),
      permissionMode: 'default', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compactGeneration: 0,
      funding: 'byok', cwd: temp(), model: 'dummy', readFiles: new Set<string>(),
    },
    tools: [], store, model: { ...model, contextWindow: 60_000, reserveOutputTokens: 4_000 },
    compact: { ...policy(2), enabled: true, maxConsecutiveFailures: 9 },
    provider: { id: 'fake', apiMode: 'openai_compat', profile: () => model, async *stream() {} },
    askUser: async () => 'deny', compactFailures: 0, verification: new Verification(), todos,
  } as unknown as LoopState
  const events: StreamEvent[] = []
  const step = async () => {
    const gen = maybeCompact(state)
    for (let next = await gen.next(); !next.done; next = await gen.next()) events.push(next.value)
  }
  await step()
  await step()
  failure = 'locked'
  await step()
  expect(events).toEqual([
    { type: 'status', message: 'compaction failed: disk full', level: 'warning' },
    { type: 'status', message: 'compaction failed: locked', level: 'warning' },
  ])
})
