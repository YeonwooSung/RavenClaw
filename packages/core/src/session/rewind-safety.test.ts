import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createSessionEngine } from '../loop/session-engine'
import { applyPatchTool } from '../tools/apply-patch'
import { editTool } from '../tools/edit'
import { notebookEditTool } from '../tools/notebook-edit'
import { enterSessionWorktree, exitSessionWorktree } from '../tools/session-worktree'
import { createDockerTerminalBackend, type TerminalRunRequest } from '../tools/terminal-backend'
import { writeTool } from '../tools/write'
import type { Message, ModelProfile, Provider, ProviderChunk, SessionEngine, SessionRecord, SessionStore, Tool, ToolContext, Turn } from '../types'
import type { ProjectTrust } from '../trust'
import { createFileHistory, formatUndoNotice } from './file-history'
import { createMemoryStore } from './memory-store'
import { rewindLastTurn, rewindToCheckpoint } from './rewind'
import { saveUncommitted } from './save-uncommitted'
import { createSqliteStore } from './sqlite-store'

const TEST_DIR = mkdtempSync(join(tmpdir(), 'raven-test-cwd-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

// These tests start dozens of git processes, which a busy machine runs slowly.
const SLOW = 60_000
const dirs: string[] = []
const worktreeSessions: string[] = []
let seq = 0

afterEach(() => {
  for (const id of worktreeSessions.splice(0)) exitSessionWorktree(id, 'remove', true)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'raven-safety-')))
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
  reserveOutputTokens: 3_200,
  inputUsdPerMTok: 0,
  outputUsdPerMTok: 0,
  cacheReadUsdPerMTok: 0,
  cacheWriteUsdPerMTok: 0,
  supportsThinking: false,
}

function sessionOf(over: Partial<SessionRecord>): SessionRecord {
  seq += 1
  return {
    id: `safety_${process.pid}_${seq}`,
    createdAt: 1,
    updatedAt: 1,
    cwd: TEST_DIR,
    model: 'dummy',
    permissionMode: 'acceptEdits',
    compactGeneration: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    funding: 'byok',
    ...over,
  }
}

const say = (text: string): ProviderChunk[] => [{ type: 'text_delta', text }, { type: 'stop', reason: 'end' }]
const call = (name: string, input: unknown): ProviderChunk[] => [
  { type: 'tool_call', id: `call_${++seq}`, name, input },
  { type: 'stop', reason: 'tool_use' },
]

async function engineOf(
  store: SessionStore,
  session: SessionRecord,
  scripts: ProviderChunk[][] = [],
  messages: Message[] = [],
  onRequest?: (n: number) => void,
): Promise<SessionEngine> {
  const queue = [...scripts]
  let requests = 0
  const provider: Provider = {
    id: 'fake',
    apiMode: 'openai_compat',
    profile: () => model,
    async *stream() {
      requests += 1
      onRequest?.(requests)
      yield* queue.shift() ?? say('ok')
    },
  }
  return createSessionEngine({
    session,
    messages,
    provider,
    store,
    tools: [writeTool, editTool] as Tool[],
    fileHistory: createFileHistory(session.id, temp()),
    fileHistoryOwnsTurn: true,
    compact: {
      enabled: false,
      autoCompactBuffer: 13_000,
      blockingBufferWhenManual: 3_000,
      protectLastMessages: 2,
      keepRecentFiles: 5,
      maxCharsPerRestoredFile: 5_000,
      maxCharsRestoredFilesTotal: 50_000,
      maxCharsPerRestoredSkill: 5_000,
      maxCharsRestoredSkillsTotal: 25_000,
      maxConsecutiveFailures: 3,
      llmSummarize: false,
    },
    model,
    maxRounds: 8,
    bare: true,
    askUser: async () => 'allow',
  })
}

async function run(engine: SessionEngine, text: string): Promise<string[]> {
  const status: string[] = []
  for await (const event of engine.submitMessage(text)) {
    if (event.type === 'status') status.push(event.message)
  }
  return status
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

function repo(): string {
  const dir = temp()
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(dir, 'f.txt'), 'base\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-m', 'init')
  return dir
}

function jobSession(over: Partial<SessionRecord> = {}): { session: SessionRecord; root: string; wt: string } {
  const root = repo()
  const session = sessionOf(over)
  const entered = enterSessionWorktree(session.id, root)
  if (!entered.job) throw new Error(entered.error)
  worktreeSessions.push(session.id)
  session.job = entered.job
  session.cwd = entered.job.worktreePath
  return { session, root, wt: entered.job.worktreePath }
}

function rewindRefs(cwd: string): string[] {
  return git(cwd, 'for-each-ref', '--format=%(refname)', 'refs/raven/rewind').split('\n').filter(Boolean)
}

for (const [name, open] of stores) {
  describe(`rewind on the ${name} store`, () => {
    test('works repeatedly, after /compact and after /clear', async () => {
      const store = open()
      const session = sessionOf({ cwd: temp() })
      await store.createSession(session)
      const engine = await engineOf(store, session)
      const ids = async () => (await store.loadMessages!(session.id)).length

      for (const text of ['1', '2', '3']) await run(engine, text)
      expect((await engine.rewindLast()).notice).toBe('dropped 2 messages')
      expect((await engine.rewindLast()).notice).toBe('dropped 2 messages')
      expect(await ids()).toBe(2)

      await run(engine, '4')
      await engine.compactNow()
      await run(engine, '5')
      expect(await engine.rewindLast()).toMatchObject({ ok: true, notice: 'dropped 2 messages', droppedText: '5' })
      await run(engine, '6')
      expect((await engine.rewindLast()).ok).toBe(true)
      await engine.compactNow()

      expect((await engine.clearKeepId()).ok).toBe(true)
      await run(engine, '7')
      expect((await engine.rewindLast()).ok).toBe(true)
      expect(await ids()).toBe(0)
      const loaded = await store.loadSession(session.id)
      expect(loaded.session.compactGeneration).toBe(engine.session.compactGeneration)

      const resumed = await engineOf(store, loaded.session, [], loaded.messages)
      await run(resumed, '8')
      expect((await resumed.rewindLast()).ok).toBe(true)
    })

    test('a session whose last boundary was a rewind at its own generation still rewinds', async () => {
      const store = open()
      const session = sessionOf({ cwd: temp() })
      await store.createSession(session)
      const engine = await engineOf(store, session)
      for (const text of ['1', '2']) await run(engine, text)
      // What earlier versions wrote: the current generation, without moving on.
      const last = (await store.loadMessages!(session.id)).slice(2).map((msg) => msg.id)
      await store.recordCompact(session.id, 0, 'rewind', last)
      const loaded = await store.loadSession(session.id)
      const resumed = await engineOf(store, loaded.session, [], loaded.messages)
      expect((await resumed.rewindLast()).ok).toBe(true)
      expect(await store.loadMessages!(session.id)).toEqual([])
    })

    test('a used generation is refused and changes nothing', async () => {
      const store = open()
      const session = sessionOf({ cwd: temp() })
      await store.createSession(session)
      const engine = await engineOf(store, session)
      await run(engine, '1')
      const ids = (await store.loadMessages!(session.id)).map((msg) => msg.id)
      await store.recordCompact(session.id, 5, 'rewind', [])
      const row = { ...session, compactGeneration: 5, title: 'changed' }
      const used = 'compact generation already used'
      await expect(store.recordCompact(session.id, 5, 'rewind', ids)).rejects.toThrow(used)
      await expect(
        store.recordCompactAndUpsertSession({ session: row, inactivatedIds: ids, generation: 5 }),
      ).rejects.toThrow(used)
      await expect(store.clearConversation({ session: row, inactivatedIds: ids, generation: 5 })).rejects.toThrow(used)
      const loaded = await store.loadSession(session.id)
      expect(loaded.messages.map((msg) => msg.id)).toEqual(ids)
      expect(loaded.session.title).not.toBe('changed')
    })

    test('a prompt merged into an unanswered one is dropped with it, and stays dropped after a reload', async () => {
      for (const job of [false, true]) {
        for (const reload of [false, true]) {
          const store = open()
          const session = job ? jobSession().session : sessionOf({ cwd: temp() })
          await store.createSession(session)
          let engine = await engineOf(store, session, [say('kept'), []], [], (n) => {
            if (n === 2) engine.abort('cancel')
          })
          const ids = async () => (await store.loadSession(session.id)).messages.map((msg) => msg.id)
          await run(engine, 'zero')
          const kept = await ids()
          await run(engine, 'first')
          await run(engine, 'second')
          if (reload) {
            const loaded = await store.loadSession(session.id)
            engine = await engineOf(store, loaded.session, [], loaded.messages)
            await run(engine, 'third')
            await engine.rewindLast()
          }
          const result = await engine.rewindLast()
          expect(result).toMatchObject({ ok: true, droppedText: 'first\n\nsecond' })
          expect(await ids()).toEqual(kept)
          expect(result.notice).toStartWith('dropped 3 messages')
        }
      }
    }, SLOW)

    test('job rewind works repeatedly, after /compact and after /clear, and saves the edits', async () => {
      const store = open()
      const { session, wt } = jobSession()
      await store.createSession(session)
      const engine = await engineOf(store, session)
      const rewindWithEdit = async (text: string) => {
        await run(engine, text)
        writeFileSync(join(wt, 'f.txt'), text)
        const result = await engine.rewindLast()
        expect(result).toMatchObject({ ok: true, droppedText: text })
        const ref = /saved as (\S+?)(;|$)/.exec(result.notice)?.[1] ?? ''
        expect(git(wt, 'show', `${ref}:f.txt`)).toBe(text)
        expect(readFileSync(join(wt, 'f.txt'), 'utf8')).toBe('base\n')
      }
      await rewindWithEdit('one')
      await rewindWithEdit('two')
      await run(engine, 'keep')
      await engine.compactNow()
      await rewindWithEdit('three')
      await engine.clearKeepId()
      await rewindWithEdit('four')
      expect(rewindRefs(wt)).toHaveLength(4)
      expect((await store.loadSession(session.id)).session.job?.pendingResetSha).toBeUndefined()
    }, SLOW)
  })
}

describe('rewind restores only the dropped turn', () => {
  async function setup(scripts: ProviderChunk[][], onRequest?: (n: number, engine: () => SessionEngine) => void) {
    const cwd = temp()
    const store = createMemoryStore()
    const session = sessionOf({ cwd })
    await store.createSession(session)
    let engine: SessionEngine
    engine = await engineOf(store, session, scripts, [], (n) => onRequest?.(n, () => engine))
    return { cwd, store, session, engine, read: (rel: string) => readFileSync(join(cwd, rel), 'utf8') }
  }

  test('a chat-only turn restores nothing; the next rewind restores the edit turn', async () => {
    const t = await setup([call('Write', { path: 'a.txt', content: 'agent' }), say('done')])
    await run(t.engine, 'edit')
    await run(t.engine, 'explain')
    expect((await t.engine.rewindLast()).notice).toBe('dropped 2 messages')
    expect(t.read('a.txt')).toBe('agent')
    expect((await t.engine.rewindLast()).notice).toBe('undo: removed 1; dropped 4 messages')
    expect(existsSync(join(t.cwd, 'a.txt'))).toBe(false)
  })

  test('after /undo, rewinding the same turn leaves older turns alone', async () => {
    const t = await setup([
      call('Write', { path: 'a.txt', content: '1' }), say('ok'),
      call('Write', { path: 'b.txt', content: '2' }), say('ok'),
    ])
    await run(t.engine, 'one')
    await run(t.engine, 'two')
    expect((await t.engine.fileHistory.undo()).removed).toEqual([join(t.cwd, 'b.txt')])
    expect((await t.engine.rewindLast()).notice).toBe('dropped 4 messages')
    expect(t.read('a.txt')).toBe('1')
  })

  test('a cancelled turn without a reply does not hide the next turn from rewind', async () => {
    const t = await setup(
      [say('kept'), [], call('Write', { path: 'a.txt', content: 'x' }), say('ok')],
      (n, engine) => {
        if (n === 2) engine().abort('cancel')
      },
    )
    await run(t.engine, 'zero')
    await run(t.engine, 'cancelled')
    await run(t.engine, 'edit')
    const result = await t.engine.rewindLast()
    expect(result.notice).toContain('undo: removed 1')
    expect(existsSync(join(t.cwd, 'a.txt'))).toBe(false)
  })

  test('an edit turn cancelled midway is still undone by its own rewind', async () => {
    const t = await setup(
      [call('Write', { path: 'a.txt', content: 'x' })],
      (n, engine) => {
        if (n === 2) engine().abort('cancel')
      },
    )
    await run(t.engine, 'edit')
    expect((await t.engine.rewindLast()).notice).toContain('undo: removed 1')
  })

  const steered = (writes: boolean): Message[] => [
    { id: 'u1', role: 'user', blocks: [{ type: 'text', text: 'edit' }], createdAt: 1 },
    { id: 'a1', role: 'assistant', blocks: [{ type: 'text', text: 'on it' }], createdAt: 2 },
    { id: 's1', role: 'user', blocks: [{ type: 'text', text: 'steer' }], createdAt: 3 },
    {
      id: 'a2',
      role: 'assistant',
      blocks: writes ? [{ type: 'tool_use', id: 'c1', name: 'Write', input: {} }] : [{ type: 'text', text: 'ok' }],
      createdAt: 4,
    },
    ...(writes
      ? [{ id: 't1', role: 'tool' as const, toolUseId: 'c1', ok: true, blocks: [{ type: 'text' as const, text: 'ok' }], createdAt: 5 }]
      : []),
  ]

  test('dropping from a steering message keeps the turn files until the turn itself is dropped', async () => {
    for (const writes of [true, false]) {
      const cwd = temp()
      const path = join(cwd, 'a.txt')
      writeFileSync(path, 'old')
      const history = createFileHistory('steer', temp())
      history.beginTurn(['u1'])
      history.snapshot(path)
      writeFileSync(path, 'new')
      history.endTurn()
      const first = await rewindLastTurn({ fileHistory: history, messages: steered(writes) })
      expect(first.notice.includes('files not restored: only the end of the turn')).toBe(writes)
      expect(readFileSync(path, 'utf8')).toBe('new')
      const second = await rewindLastTurn({ fileHistory: history, messages: first.messages })
      expect(second.notice).toBe('undo: restored 1; dropped 2 messages')
      expect(readFileSync(path, 'utf8')).toBe('old')
    }
  })

  test('a turn from an earlier process says its files were not restored', async () => {
    const t = await setup([call('Write', { path: 'a.txt', content: 'x' }), say('ok')])
    await run(t.engine, 'edit')
    const loaded = await t.store.loadSession(t.session.id)
    const resumed = await engineOf(t.store, loaded.session, [
      call('Write', { path: 'b.txt', content: 'y' }), say('ok'),
    ], loaded.messages)
    await run(resumed, 'more')
    expect((await resumed.rewindLast()).notice).toBe('undo: removed 1; dropped 4 messages')
    expect((await resumed.rewindLast()).notice).toBe(
      'dropped 4 messages; files not restored: no file history for the dropped turn',
    )
    expect(t.read('a.txt')).toBe('x')
  })

  test('a turn compacted out of the conversation is not rewound', async () => {
    const t = await setup([call('Write', { path: 'a.txt', content: 'x' }), say('ok')])
    await run(t.engine, 'edit')
    await t.engine.compactNow()
    const result = await t.engine.rewindLast()
    expect(result.ok).toBe(false)
    expect(result.notice).toContain('compaction summarized the start of this turn')
    expect(t.read('a.txt')).toBe('x')
  })

  test('an approved write that runs after a resume belongs to the last turn', async () => {
    const t = await setup([])
    await run(t.engine, 'edit')
    const callId = 'late'
    const asst: Extract<Message, { role: 'assistant' }> = {
      id: 'late_a',
      role: 'assistant',
      blocks: [{ type: 'tool_use', id: callId, name: 'Write', input: { path: 'a.txt', content: 'x' } }],
      createdAt: 9,
    }
    await t.store.persistToolCalls(t.session.id, asst)
    await t.store.upsertPendingAsk({
      callId, sessionId: t.session.id, tool: 'Write', input: { path: 'a.txt', content: 'x' }, message: 'ok?', createdAt: 1,
    } as Parameters<SessionStore['upsertPendingAsk']>[0])
    const loaded = await t.store.loadSession(t.session.id)
    const resumed = await engineOf(t.store, loaded.session, [], loaded.messages)
    expect(await resumed.applyAskAnswer(callId, 'allow')).toBe('matched')
    expect(t.read('a.txt')).toBe('x')
    expect((await resumed.rewindLast()).notice).toContain('undo: removed 1')
    expect(existsSync(join(t.cwd, 'a.txt'))).toBe(false)
  })
})

test('a failed todo write keeps the notice about the restored files', async () => {
  const store = createMemoryStore()
  const session = sessionOf({ cwd: temp() })
  await store.createSession(session)
  const engine = await engineOf(store, session, [call('Write', { path: 'a.txt', content: 'x' }), say('ok')])
  await run(engine, 'edit')
  store.upsertSession = async () => {
    throw new Error('disk full')
  }
  const result = await engine.rewindLast()
  expect(result.ok).toBe(false)
  expect(result.notice).toStartWith('undo: removed 1; dropped 4 messages')
  expect(result.notice).toEndWith('; rewind persist failed')
})

describe('undo leaves later edits alone', () => {
  const notebook = (source: string) => JSON.stringify({
    cells: [{ id: 'c1', cell_type: 'markdown', metadata: {}, source }],
    metadata: {}, nbformat: 4, nbformat_minor: 5,
  })
  const cases: Array<{ name: string; file: string; before: string | null; tool: Tool; input: unknown }> = [
    { name: 'Write new', file: 'a.txt', before: null, tool: writeTool as Tool, input: { path: 'a.txt', content: 'one\ntwo\n' } },
    { name: 'Write over', file: 'a.txt', before: 'one\n', tool: writeTool as Tool, input: { path: 'a.txt', content: 'two\n' } },
    { name: 'Edit CRLF', file: 'a.txt', before: 'one\r\nend\r\n', tool: editTool as Tool, input: { path: 'a.txt', old_string: 'one', new_string: 'é' } },
    { name: 'ApplyPatch create', file: 'a.txt', before: null, tool: applyPatchTool as Tool, input: { operations: [{ type: 'create_file', path: 'a.txt', diff: '+one' }] } },
    { name: 'ApplyPatch update', file: 'a.txt', before: 'one\n', tool: applyPatchTool as Tool, input: { operations: [{ type: 'update_file', path: 'a.txt', diff: '@@ -1,1 +1,1 @@\n-one\n+two' }] } },
    { name: 'ApplyPatch delete', file: 'a.txt', before: 'one\n', tool: applyPatchTool as Tool, input: { operations: [{ type: 'delete_file', path: 'a.txt' }] } },
    { name: 'NotebookEdit', file: 'a.ipynb', before: notebook('one'), tool: notebookEditTool as Tool, input: { path: 'a.ipynb', cell_id: 'c1', new_source: 'two' } },
  ]
  for (const item of cases) {
    test(item.name, async () => {
      for (const userEdits of [false, true]) {
        const cwd = temp()
        const path = join(cwd, item.file)
        if (item.before !== null) writeFileSync(path, item.before)
        const history = createFileHistory('tools', temp())
        history.beginTurn(['u1'])
        const turn: Turn = {
          id: 't', sessionId: 's', messages: [], round: 1, maxRounds: 8, graceUsed: false,
          abort: new AbortController(), permissionMode: 'default', compactGeneration: 0, funding: 'byok',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cwd, model: 'dummy', readFiles: new Set([path]),
        }
        const ctx: ToolContext = { turn, signal: turn.abort.signal, onProgress: () => {}, fileHistory: history }
        const parsed = item.tool.parse(item.input)
        if (!parsed.ok) throw new Error(parsed.message)
        await item.tool.execute(parsed.value, ctx)
        const after = existsSync(path) ? readFileSync(path, 'utf8') : null
        expect(after).not.toBe(item.before)
        // Before the turn ends, so only the hash the tool recorded can tell them apart.
        if (userEdits) writeFileSync(path, 'user work')
        history.endTurn()
        const result = await history.undo()
        if (userEdits) {
          expect(result).toEqual({ restored: [], removed: [], skipped: [path] })
          expect(readFileSync(path, 'utf8')).toBe('user work')
          expect(formatUndoNotice(result)).toContain(path)
        } else {
          expect(result.skipped).toBeUndefined()
          expect(existsSync(path) ? readFileSync(path, 'utf8') : null).toBe(item.before)
        }
      }
    })
  }

  test('an edit between two of the agent writes is not thrown away', async () => {
    const path = join(temp(), 'a.txt')
    writeFileSync(path, 'old')
    const history = createFileHistory('mixed', temp())
    history.beginTurn()
    history.snapshot(path)
    writeFileSync(path, 'agent')
    history.recordWrite!(path, 'agent')
    writeFileSync(path, 'agent + user')
    history.snapshot(path)
    writeFileSync(path, 'agent + user + agent')
    history.recordWrite!(path, 'agent + user + agent')
    history.endTurn()
    expect((await history.undo()).skipped).toEqual([path])
    expect(readFileSync(path, 'utf8')).toBe('agent + user + agent')
  })

  test('a skipped file does not block the other files or the next undo', async () => {
    const cwd = temp()
    const [a, b, c] = ['a', 'b', 'c'].map((rel) => join(cwd, rel)) as [string, string, string]
    const history = createFileHistory('skip', temp())
    for (const paths of [[c], [a, b]]) {
      history.beginTurn()
      for (const path of paths) {
        history.snapshot(path)
        writeFileSync(path, 'agent')
      }
      history.endTurn()
    }
    writeFileSync(a, 'user')
    const first = await history.undo()
    expect(first).toEqual({ restored: [], removed: [b], skipped: [a] })
    expect((await history.undo()).removed).toEqual([c])
    expect(readFileSync(a, 'utf8')).toBe('user')
  })

  test('docker: a changed file is skipped without an exec, the rest goes through the container', async () => {
    const cwd = temp()
    const calls: TerminalRunRequest[] = []
    const backend = createDockerTerminalBackend({
      image: 'bash:5',
      runCommand: async (req) => {
        calls.push(req)
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    const history = createFileHistory('docker', temp(), { backend, cwd })
    const [a, b] = [join(cwd, 'a'), join(cwd, 'b')]
    const bytes = Uint8Array.from([0xff, 0x00, 0xfe])
    writeFileSync(a, 'old')
    writeFileSync(b, bytes)
    history.beginTurn(['u1'])
    for (const path of [a, b]) {
      history.snapshot(path)
      writeFileSync(path, 'agent')
      history.recordWrite!(path, 'agent')
    }
    history.endTurn()
    writeFileSync(a, 'user')
    expect(await history.undoTurn!(['u1'])).toEqual({ restored: [b], removed: [], skipped: [a] })
    expect(calls).toHaveLength(1)
    expect(new Uint8Array(calls[0]?.stdin as Uint8Array)).toEqual(bytes)
    expect(readFileSync(a, 'utf8')).toBe('user')
  })

  test('rewind names the skipped file', async () => {
    const path = join(temp(), 'a.txt')
    const history = createFileHistory('name', temp())
    history.beginTurn(['u1'])
    history.snapshot(path)
    writeFileSync(path, 'agent')
    history.endTurn()
    writeFileSync(path, 'user')
    const messages: Message[] = [{ id: 'u1', role: 'user', blocks: [{ type: 'text', text: 'x' }], createdAt: 1 }]
    const result = await rewindLastTurn({ fileHistory: history, messages })
    expect(result.notice).toBe(`undo: left as is because something else changed them: ${path}; dropped 1 message`)
    expect(readFileSync(path, 'utf8')).toBe('user')
  })
})

describe('job rewind saves uncommitted work', () => {
  const turn = (dirty: boolean, commitSha: string): Message[] => [
    { id: 'u1', role: 'user', blocks: [{ type: 'text', text: 'a' }], createdAt: 1 },
    { id: 'a1', role: 'assistant', blocks: [{ type: 'text', text: 'b' }], createdAt: 2, checkpoint: { commitSha, todoSnapshot: [], dirty } },
    { id: 'u2', role: 'user', blocks: [{ type: 'text', text: 'c' }], createdAt: 3 },
  ]

  async function rewind(t: { session: SessionRecord }, dirty = false, trust?: ProjectTrust) {
    const store = createMemoryStore()
    await store.createSession(t.session)
    return rewindToCheckpoint({ session: t.session, messages: turn(dirty, t.session.job!.baseCommitSha), store, trust })
  }

  test('saves tracked, untracked and staged-only content, not ignored files, and names the ref', async () => {
    const t = jobSession()
    writeFileSync(join(t.wt, '.gitignore'), 'secret\n')
    writeFileSync(join(t.wt, 'secret'), 'ignored')
    writeFileSync(join(t.wt, 'new.txt'), 'untracked')
    writeFileSync(join(t.wt, 'f.txt'), 'staged\n')
    git(t.wt, 'add', 'f.txt')
    writeFileSync(join(t.wt, 'f.txt'), 'worktree\n')
    const result = await rewind(t, true)
    expect(result.ok).toBe(true)
    const [ref, ...more] = rewindRefs(t.wt)
    expect(more).toEqual([])
    expect(ref).toMatch(new RegExp(`^refs/raven/rewind/${t.session.id}/\\d{8}T\\d{9}Z$`))
    expect(result.notice).toBe(
      `dropped 1 message; uncommitted changes saved as ${ref}; the checkpoint had uncommitted edits, which are not part of it`,
    )
    expect(git(t.wt, 'show', `${ref}:f.txt`)).toBe('worktree')
    expect(git(t.wt, 'show', `${ref}^2:f.txt`)).toBe('staged')
    expect(git(t.wt, 'show', `${ref}:new.txt`)).toBe('untracked')
    expect(git(t.wt, 'ls-tree', '--name-only', ref!)).not.toContain('secret')
    expect(readFileSync(join(t.wt, 'secret'), 'utf8')).toBe('ignored')
    expect(readFileSync(join(t.wt, 'f.txt'), 'utf8')).toBe('base\n')
  })

  test('a clean worktree saves nothing', async () => {
    const t = jobSession()
    expect((await rewind(t)).notice).toBe('dropped 1 message')
    expect(rewindRefs(t.wt)).toEqual([])
  })

  test('saving leaves the index, worktree and hooks alone and needs no identity', () => {
    const root = repo()
    git(root, 'config', '--unset', 'user.name')
    git(root, 'config', '--unset', 'user.email')
    git(root, 'config', 'user.useConfigOnly', 'true')
    for (const hook of ['pre-commit', 'post-index-change', 'reference-transaction', 'post-commit']) {
      const path = join(root, '.git/hooks', hook)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, `#!/bin/sh\ntouch "${join(root, '.git', 'hook-ran')}"\nexit 1\n`)
      chmodSync(path, 0o755)
    }
    writeFileSync(join(root, 'f.txt'), 'edit\n')
    writeFileSync(join(root, 'n.txt'), 'new\n')
    const index = readFileSync(join(root, '.git/index'))
    expect(saveUncommitted(root, 's', 'HEAD', { root, trusted: true })).toMatchObject({ ok: true, ref: expect.any(String) })
    expect(readFileSync(join(root, '.git/index')).equals(index)).toBe(true)
    expect(existsSync(join(root, '.git', 'hook-ran'))).toBe(false)
    expect(git(root, 'status', '--porcelain')).toBe('M f.txt\n?? n.txt')
  })

  test('saves conflicted files during a merge, and resets', async () => {
    const t = jobSession()
    git(t.wt, 'checkout', '-b', 'side')
    writeFileSync(join(t.wt, 'f.txt'), 'side\n')
    git(t.wt, 'commit', '-am', 'side')
    git(t.wt, 'checkout', t.session.job!.shadowBranch)
    writeFileSync(join(t.wt, 'f.txt'), 'ours\n')
    git(t.wt, 'commit', '-am', 'ours')
    expect(spawnSync('git', ['merge', 'side'], { cwd: t.wt }).status).toBe(1)
    writeFileSync(join(t.wt, 'f.txt'), 'half resolved\n')
    expect((await rewind(t)).ok).toBe(true)
    expect(git(t.wt, 'show', `${rewindRefs(t.wt)[0]}:f.txt`)).toBe('half resolved')
  })

  test('saves on an unborn HEAD', () => {
    const root = temp()
    git(root, 'init')
    expect(saveUncommitted(root, 's', 'HEAD')).toEqual({ ok: true })
    writeFileSync(join(root, 'n.txt'), 'new\n')
    const saved = saveUncommitted(root, 's', 'HEAD')
    expect(git(root, 'show', `${saved.ok ? saved.ref : ''}:n.txt`)).toBe('new')
  })

  test('saves edits git status hides and ignored files the reset would overwrite', () => {
    const root = repo()
    for (const rel of ['conf', 'skip', 'gone/deep', 'plain']) {
      mkdirSync(dirname(join(root, rel)), { recursive: true })
      writeFileSync(join(root, rel), 'v1\n')
    }
    git(root, 'add', '-A')
    git(root, 'commit', '-m', 'v1')
    const target = git(root, 'rev-parse', 'HEAD')
    git(root, 'rm', '-r', 'gone', 'plain')
    writeFileSync(join(root, '.gitignore'), 'gone\nplain\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', 'v2')
    writeFileSync(join(root, 'gone'), 'file where the target has a directory\n')
    writeFileSync(join(root, 'plain'), 'ignored now\n')
    git(root, 'update-index', '--assume-unchanged', 'conf')
    git(root, 'update-index', '--skip-worktree', 'skip')
    writeFileSync(join(root, 'conf'), 'local\n')
    writeFileSync(join(root, 'skip'), 'local too\n')
    expect(git(root, 'status', '--porcelain')).toBe('')
    const saved = saveUncommitted(root, 's', target)
    const ref = saved.ok ? saved.ref : ''
    expect(git(root, 'show', `${ref}:conf`)).toBe('local')
    expect(git(root, 'show', `${ref}:skip`)).toBe('local too')
    expect(git(root, 'show', `${ref}:plain`)).toBe('ignored now')
    expect(git(root, 'show', `${ref}:gone`)).toContain('file where')
  })

  test('refuses to reset when saving fails, and drops nothing', async () => {
    const t = jobSession()
    writeFileSync(join(t.wt, 'f.txt'), 'edit\n')
    writeFileSync(join(t.wt, 'locked'), 'x')
    chmodSync(join(t.wt, 'locked'), 0)
    const result = await rewind(t)
    expect(result.ok).toBe(false)
    expect(result.notice).toStartWith('rewind reset failed: could not save the work it would drop, nothing was reset:')
    expect(result.messages).toHaveLength(3)
    expect(t.session.job?.pendingResetSha).toBeUndefined()
    expect(readFileSync(join(t.wt, 'f.txt'), 'utf8')).toBe('edit\n')
  })

  test('a worktree without its .git file never resets the repository around it', async () => {
    const t = jobSession()
    writeFileSync(join(t.root, 'f.txt'), 'main checkout work\n')
    const link = readFileSync(join(t.wt, '.git'), 'utf8')
    unlinkSync(join(t.wt, '.git'))
    expect((await rewind(t)).ok).toBe(false)
    expect(readFileSync(join(t.root, 'f.txt'), 'utf8')).toBe('main checkout work\n')
    writeFileSync(join(t.wt, '.git'), link)
  })

  test('edits inside a submodule survive', async () => {
    const t = jobSession()
    const inner = repo()
    git(t.wt, '-c', 'protocol.file.allow=always', 'submodule', 'add', inner, 'sub')
    git(t.wt, 'commit', '-m', 'sub')
    t.session.job!.baseCommitSha = git(t.wt, 'rev-parse', 'HEAD')
    git(t.wt, 'config', 'submodule.recurse', 'true')
    writeFileSync(join(t.wt, 'sub', 'f.txt'), 'inner edit\n')
    expect((await rewind(t, false, { root: t.wt, trusted: true })).notice).toBe('dropped 1 message')
    expect(readFileSync(join(t.wt, 'sub', 'f.txt'), 'utf8')).toBe('inner edit\n')
  })

  test('crash resume saves first and the next turn shows the ref', async () => {
    const t = jobSession()
    const store = createMemoryStore()
    const messages = turn(true, t.session.job!.baseCommitSha).slice(0, 2)
    t.session.job = { ...t.session.job!, pendingResetSha: t.session.job!.baseCommitSha }
    await store.createSession(t.session)
    writeFileSync(join(t.wt, 'f.txt'), 'edit\n')
    const engine = await engineOf(store, t.session, [], messages)
    const ref = rewindRefs(t.wt)[0]
    expect(git(t.wt, 'show', `${ref}:f.txt`)).toBe('edit')
    expect(readFileSync(join(t.wt, 'f.txt'), 'utf8')).toBe('base\n')
    const status = await run(engine, 'go')
    expect(status[0]).toContain(`uncommitted changes saved as ${ref}`)
    expect(status[0]).toContain('the checkpoint had uncommitted edits')
    expect(await run(engine, 'again')).toEqual([])
  })

  test('refuses when a file the target needs would replace a nested repository', async () => {
    for (const [at, ignored] of [['n', false], ['n/deep', false], ['n', true]] as const) {
      const root = repo()
      writeFileSync(join(root, 'n'), 'a file at the target\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-m', 'n')
      const target = git(root, 'rev-parse', 'HEAD')
      git(root, 'rm', 'n')
      if (ignored) writeFileSync(join(root, '.gitignore'), 'n\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-m', 'without n')
      const inner = join(root, at)
      mkdirSync(inner, { recursive: true })
      git(inner, 'init')
      git(inner, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'inner')
      writeFileSync(join(inner, 'only-here'), 'uncommitted\n')
      expect(saveUncommitted(root, 's', target)).toMatchObject({
        ok: false,
        error: expect.stringContaining('nested git repository'),
      })
      expect(rewindRefs(root)).toEqual([])
    }
  }, SLOW)

  const lockOf = (wt: string) => join(git(wt, 'rev-parse', '--absolute-git-dir'), 'index.lock')
  async function submit(engine: SessionEngine, text: string) {
    const gen = engine.submitMessage(text)
    const status: string[] = []
    while (true) {
      const next = await gen.next()
      if (next.done) return { status, end: next.value }
      if (next.value.type === 'status') status.push(next.value.message)
    }
  }

  for (const [name, open] of stores) {
    test(`${name}: no turn runs while a rewind reset is pending, so none of its commits are lost`, async () => {
      const t = jobSession({ jobAutoCommit: true })
      const store = open()
      await store.createSession(t.session)
      const work = join(t.wt, 'work.txt')
      let requests = 0
      const engine = await engineOf(
        store,
        t.session,
        [say('hi'), say('two'), call('Write', { path: work, content: 'precious\n' }), say('done')],
        [],
        () => {
          requests += 1
        },
      )
      await run(engine, 'one')
      await run(engine, 'two')
      const lock = lockOf(t.wt)
      writeFileSync(lock, '')
      expect((await engine.rewindLast()).ok).toBe(false)
      const before = await store.loadMessages!(t.session.id)

      const refused = await submit(engine, 'make work')
      expect(refused.end.reason).toBe('rewind_pending')
      expect(refused.status).toHaveLength(1)
      for (const part of ['index.lock', 'was not run', t.wt]) expect(refused.status[0]).toContain(part)
      expect(requests).toBe(2)
      expect(existsSync(work)).toBe(false)
      expect(await store.loadMessages!(t.session.id)).toEqual(before)

      unlinkSync(lock)
      expect((await submit(engine, 'make work')).end.reason).toBe('completed')
      expect(engine.session.job?.pendingResetSha).toBeUndefined()
      expect((await submit(engine, 'next')).status).toEqual([])
      expect(readFileSync(work, 'utf8')).toBe('precious\n')
      expect(git(t.wt, 'show', 'HEAD:work.txt')).toBe('precious')
    }, SLOW)

    test(`${name}: a reset that failed at the start and then worked leaves no old warning`, async () => {
      const t = jobSession()
      t.session.job = { ...t.session.job!, pendingResetSha: t.session.job!.baseCommitSha }
      const store = open()
      await store.createSession(t.session)
      const lock = lockOf(t.wt)
      writeFileSync(lock, '')
      const engine = await engineOf(store, t.session, [say('hi')])
      expect(engine.session.job?.pendingResetSha).toBeDefined()
      unlinkSync(lock)
      expect(await submit(engine, 'go')).toEqual({ status: [], end: { reason: 'completed' } })
      expect(engine.session.job?.pendingResetSha).toBeUndefined()
    }, SLOW)

    test(`${name}: commits made between a crash and the resume are saved and named`, async () => {
      const t = jobSession()
      const store = open()
      const base = t.session.job!.baseCommitSha
      t.session.job = { ...t.session.job!, pendingResetSha: base }
      await store.createSession(t.session)
      writeFileSync(join(t.wt, 'mine.txt'), 'mine\n')
      git(t.wt, 'add', '-A')
      git(t.wt, 'commit', '-m', 'mine')
      const head = git(t.wt, 'rev-parse', 'HEAD')
      const loaded = await store.loadSession(t.session.id)
      const engine = await engineOf(store, loaded.session, [], loaded.messages)
      expect(git(t.wt, 'rev-parse', 'HEAD')).toBe(base)
      const [ref, ...more] = rewindRefs(t.wt)
      expect(more).toEqual([])
      expect(git(t.wt, 'rev-parse', ref ?? 'no-ref')).toBe(head)
      const next = await submit(engine, 'go')
      expect(next.status).toEqual([expect.stringContaining(`commits saved as ${ref}`)])
      expect(next.end.reason).toBe('completed')
    }, SLOW)
  }

  test('a rewind that drops commits saves and names them, alone or under uncommitted changes', async () => {
    for (const dirty of [false, true]) {
      const t = jobSession()
      writeFileSync(join(t.wt, 'f.txt'), 'committed\n')
      git(t.wt, 'commit', '-am', 'work')
      const head = git(t.wt, 'rev-parse', 'HEAD')
      if (dirty) writeFileSync(join(t.wt, 'f.txt'), 'edited\n')
      const result = await rewind(t)
      const [ref] = rewindRefs(t.wt)
      const what = dirty ? 'uncommitted changes and commits' : 'commits'
      expect(result.notice).toBe(`dropped 1 message; ${what} saved as ${ref}`)
      expect(git(t.wt, 'rev-parse', dirty ? `${ref}^1` : ref!)).toBe(head)
    }
  }, SLOW)

  test('commits that cannot be saved are not dropped', async () => {
    const t = jobSession()
    writeFileSync(join(t.wt, 'f.txt'), 'committed\n')
    git(t.wt, 'commit', '-am', 'work')
    const head = git(t.wt, 'rev-parse', 'HEAD')
    // A ref with this name leaves no room for refs below it.
    git(t.wt, 'update-ref', 'refs/raven/rewind', 'HEAD')
    const result = await rewind(t)
    expect(result.ok).toBe(false)
    expect(result.notice).toContain('nothing was reset')
    expect(git(t.wt, 'rev-parse', 'HEAD')).toBe(head)

    const store = createMemoryStore()
    t.session.job = { ...t.session.job!, pendingResetSha: t.session.job!.baseCommitSha }
    await store.createSession(t.session)
    const engine = await engineOf(store, t.session)
    const refused = await submit(engine, 'go')
    expect(refused.end.reason).toBe('rewind_pending')
    expect(refused.status[0]).toContain('nothing was reset')
    expect(git(t.wt, 'rev-parse', 'HEAD')).toBe(head)
  }, SLOW)

  for (const kind of ['dirty', 'staged', 'commits']) {
    test(`a reset that keeps failing reuses its ref until the work changes: ${kind}`, async () => {
      const t = jobSession()
      const store = createMemoryStore()
      writeFileSync(join(t.wt, 'f.txt'), 'edit\n')
      if (kind === 'staged') {
        git(t.wt, 'add', 'f.txt')
        writeFileSync(join(t.wt, 'f.txt'), 'base\n')
      }
      if (kind === 'commits') git(t.wt, 'commit', '-am', 'work')
      t.session.job = { ...t.session.job!, pendingResetSha: t.session.job!.baseCommitSha }
      await store.createSession(t.session)
      const lock = lockOf(t.wt)
      writeFileSync(lock, '')
      const engine = await engineOf(store, t.session)
      const [ref] = rewindRefs(t.wt)
      for (let i = 0; i < 2; i++) expect((await submit(engine, 'go')).status[0]).toContain(`saved as ${ref}`)
      expect(rewindRefs(t.wt)).toEqual([ref!])
      writeFileSync(join(t.wt, 'f.txt'), 'another edit\n')
      await submit(engine, 'go')
      expect(rewindRefs(t.wt)).toHaveLength(2)
      unlinkSync(lock)
      expect((await submit(engine, 'go')).end.reason).toBe('completed')
    }, SLOW)
  }

  test('saves more hidden and ignored paths than fit in an argument list', () => {
    const root = repo()
    mkdirSync(join(root, 'm'))
    const long = 'a_long_file_name_to_grow_the_argument_list_'.repeat(5)
    for (let i = 0; i < 6000; i++) writeFileSync(join(root, 'm', `${long}${i}`), '')
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'm')
    const target = git(root, 'rev-parse', 'HEAD')
    const hide = spawnSync('sh', ['-c', 'git ls-files m | git update-index --assume-unchanged --stdin'], { cwd: root })
    expect(hide.status).toBe(0)
    writeFileSync(join(root, 'm', `${long}0`), 'hidden edit\n')
    const hidden = saveUncommitted(root, 's', target)
    expect(hidden.ok).toBe(true)
    expect(git(root, 'show', `${hidden.ok ? hidden.ref : ''}:m/${long}0`)).toBe('hidden edit')

    git(root, 'rm', '-rqf', '--cached', 'm')
    writeFileSync(join(root, '.gitignore'), 'm\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'ignore m')
    const ignored = saveUncommitted(root, 's', target)
    expect(ignored.ok).toBe(true)
    expect(git(root, 'show', `${ignored.ok ? ignored.ref : ''}:m/${long}0`)).toBe('hidden edit')
  }, SLOW)

  test('crash resume refuses to reset when saving fails, and says so', async () => {
    const t = jobSession()
    const store = createMemoryStore()
    t.session.job = { ...t.session.job!, pendingResetSha: t.session.job!.baseCommitSha }
    await store.createSession(t.session)
    writeFileSync(join(t.wt, 'f.txt'), 'edit\n')
    writeFileSync(join(t.wt, 'locked'), 'x')
    chmodSync(join(t.wt, 'locked'), 0)
    const engine = await engineOf(store, t.session)
    expect(readFileSync(join(t.wt, 'f.txt'), 'utf8')).toBe('edit\n')
    expect(engine.session.job?.pendingResetSha).toBe(t.session.job.pendingResetSha)
    expect((await run(engine, 'go'))[0]).toContain('nothing was reset')
    chmodSync(join(t.wt, 'locked'), 0o644)
    expect((await engine.rewindLast()).notice).toContain('uncommitted changes saved as')
  })
})
