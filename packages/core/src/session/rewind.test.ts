import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSessionEngine } from '../loop/session-engine'
import type {
  CompactPolicy,
  Message,
  ModelProfile,
  Provider,
  ProviderChunk,
  SessionRecord,
  SessionStore,
  StreamEvent,
} from '../types'
import { enterSessionWorktree, exitSessionWorktree, getSessionWorktree } from '../tools/session-worktree'
import { todoJsonPath } from '../tools/todo'
import { createFileHistory } from './file-history'
import { createMemoryStore } from './memory-store'
import {
  dropLastUserTurn,
  formatRewindNotice,
  lastUserText,
  maybeFinishRewindReset,
  rewindLastTurn,
  rewindToCheckpoint,
} from './rewind'
import { createSqliteStore } from './sqlite-store'

// Many tests start dozens of git processes, which is slow while other suites run.
setDefaultTimeout(60_000)

const TEST_DIR = mkdtempSync(join(tmpdir(), 'raven-test-cwd-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

function user(id: string, text: string, createdAt: number): Message {
  return { id, role: 'user', blocks: [{ type: 'text', text }], createdAt }
}

function assistant(id: string, text: string, createdAt: number): Message {
  return { id, role: 'assistant', blocks: [{ type: 'text', text }], createdAt }
}

function tool(id: string, toolUseId: string, text: string, createdAt: number): Message {
  return { id, role: 'tool', toolUseId, ok: true, blocks: [{ type: 'text', text }], createdAt }
}

describe('dropLastUserTurn', () => {
  test('keeps earlier history and drops the last user plus assistant and tool after it', () => {
    const messages: Message[] = [
      user('u1', 'first', 1),
      assistant('a1', 'ok', 2),
      tool('t1', 'call-1', 'done', 3),
      user('u2', 'second', 4),
      assistant('a2', 'working', 5),
      tool('t2', 'call-2', 'patched', 6),
    ]
    const next = dropLastUserTurn(messages)
    expect(next.map((msg) => msg.id)).toEqual(['u1', 'a1', 't1'])
    expect(messages).toHaveLength(6)
  })

  test('drops a trailing user with no reply', () => {
    const messages: Message[] = [user('u1', 'first', 1), assistant('a1', 'ok', 2), user('u2', 'again', 3)]
    expect(dropLastUserTurn(messages).map((msg) => msg.id)).toEqual(['u1', 'a1'])
  })

  test('returns the same array when there is no user turn', () => {
    const messages: Message[] = [assistant('a1', 'orphan', 1)]
    expect(dropLastUserTurn(messages)).toBe(messages)
    expect(dropLastUserTurn([])).toEqual([])
  })
})

describe('formatRewindNotice', () => {
  test('describes blocked, empty, and combined file plus message rewinds', () => {
    expect(formatRewindNotice({ restored: [], removed: [], blocked: true }, 0)).toBe(
      'a turn is in progress',
    )
    expect(formatRewindNotice({ restored: [], removed: [] }, 0)).toBe('nothing to rewind')
    expect(formatRewindNotice({ restored: [], removed: [] }, 1)).toBe('dropped 1 message')
    expect(formatRewindNotice({ restored: ['a'], removed: ['b'] }, 3)).toBe(
      'undo: restored 1, removed 1; dropped 3 messages',
    )
  })
})

describe('lastUserText', () => {
  test('lastUserText concatenates text blocks and ignores images', () => {
    expect(
      lastUserText([
        {
          id: 'u',
          role: 'user',
          createdAt: 1,
          blocks: [
            { type: 'text', text: 'fix ' },
            { type: 'image', mediaType: 'image/png', data: 'x' },
            { type: 'text', text: 'login' },
          ],
        },
      ]),
    ).toBe('fix login')
  })
})

describe('rewindLastTurn', () => {
  test('undoes the last closed generation and drops that user turn', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-rewind-'))
    const cwd = mkdtempSync(join(tmpdir(), 'raven-rewind-cwd-'))
    const existing = join(cwd, 'a.txt')
    const created = join(cwd, 'b.txt')
    writeFileSync(existing, 'old\n')
    const history = createFileHistory('sess_rewind', home)
    history.beginTurn(['u2'])
    history.snapshot(existing)
    writeFileSync(existing, 'new\n')
    history.snapshot(created)
    writeFileSync(created, 'fresh\n')
    history.endTurn()

    const messages: Message[] = [
      user('u1', 'first', 1),
      assistant('a1', 'ok', 2),
      user('u2', 'edit files', 3),
      assistant('a2', 'patched', 4),
      tool('t2', 'edit-1', 'wrote', 5),
    ]
    const result = await rewindLastTurn({ fileHistory: history, messages })
    expect(result.ok).toBe(true)
    expect(result.messages.map((msg) => msg.id)).toEqual(['u1', 'a1'])
    expect(readFileSync(existing, 'utf8')).toBe('old\n')
    expect(result.notice).toContain('restored 1')
    expect(result.notice).toContain('removed 1')
    expect(result.notice).toContain('dropped 3 messages')
  })

  test('does not drop messages while a generation is open', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-rewind-open-'))
    const cwd = mkdtempSync(join(tmpdir(), 'raven-rewind-open-cwd-'))
    const live = join(cwd, 'live.txt')
    writeFileSync(live, 'old\n')
    const history = createFileHistory('sess_open', home)
    history.beginTurn()
    history.snapshot(live)
    writeFileSync(live, 'new\n')

    const messages: Message[] = [user('u1', 'edit', 1), assistant('a1', 'working', 2)]
    const result = await rewindLastTurn({ fileHistory: history, messages })
    expect(result.ok).toBe(false)
    expect(result.notice).toBe('a turn is in progress')
    expect(result.messages).toBe(messages)
    expect(readFileSync(live, 'utf8')).toBe('new\n')
  })

  test('refuses while a later generation is open even if a prior turn can undo', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-rewind-prior-'))
    const cwd = mkdtempSync(join(tmpdir(), 'raven-rewind-prior-cwd-'))
    const prior = join(cwd, 'prior.txt')
    const live = join(cwd, 'live.txt')
    writeFileSync(prior, 'old-prior\n')
    writeFileSync(live, 'old-live\n')
    const history = createFileHistory('sess_prior', home)
    history.beginTurn()
    history.snapshot(prior)
    writeFileSync(prior, 'new-prior\n')
    history.endTurn()
    history.beginTurn()
    history.snapshot(live)
    writeFileSync(live, 'new-live\n')

    const messages: Message[] = [
      user('u1', 'first', 1),
      assistant('a1', 'ok', 2),
      user('u2', 'second', 3),
    ]
    const result = await rewindLastTurn({ fileHistory: history, messages })
    expect(result.ok).toBe(false)
    expect(result.notice).toBe('a turn is in progress')
    expect(result.messages).toBe(messages)
    expect(readFileSync(prior, 'utf8')).toBe('new-prior\n')
    expect(readFileSync(live, 'utf8')).toBe('new-live\n')
  })

  test('inactivates dropped messages before undoing files', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-rewind-store-'))
    const history = createFileHistory('sess_store', home)
    history.beginTurn()
    history.endTurn()
    const messages: Message[] = [user('u1', 'keep', 1), assistant('a1', 'ok', 2), user('u2', 'drop', 3)]
    const inactivated: string[] = []
    const store = {
      async recordCompact(_sessionId: string, _generation: number, _summary: string, ids: string[]) {
        inactivated.push(...ids)
      },
    } as SessionStore
    const result = await rewindLastTurn({
      fileHistory: history,
      messages,
      store,
      sessionId: 'sess_store',
      generation: 1,
    })
    expect(result.ok).toBe(true)
    expect(result.messages.map((msg) => msg.id)).toEqual(['u1', 'a1'])
    expect(inactivated).toEqual(['u2'])
  })

  test('does not undo files when persist fails', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-rewind-fail-'))
    const cwd = mkdtempSync(join(tmpdir(), 'raven-rewind-fail-cwd-'))
    const path = join(cwd, 'keep.txt')
    writeFileSync(path, 'old\n')
    const history = createFileHistory('sess_fail', home)
    history.beginTurn()
    history.snapshot(path)
    writeFileSync(path, 'new\n')
    history.endTurn()
    const messages: Message[] = [user('u1', 'edit', 1), assistant('a1', 'ok', 2)]
    const store = {
      async recordCompact() {
        throw new Error('disk full')
      },
    } as unknown as SessionStore
    const result = await rewindLastTurn({
      fileHistory: history,
      messages,
      store,
      sessionId: 'sess_fail',
    })
    expect(result.ok).toBe(false)
    expect(result.notice).toBe('rewind persist failed')
    expect(readFileSync(path, 'utf8')).toBe('new\n')
  })
})

describe('rewindLastTurn todo restore', () => {
  function sessionOf(over: Partial<SessionRecord> = {}): SessionRecord {
    return {
      id: 'sess_todo',
      createdAt: 1,
      updatedAt: 1,
      cwd: TEST_DIR,
      model: 'dummy',
      permissionMode: 'default',
      compactGeneration: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      funding: 'byok',
      ...over,
    }
  }

  test('restores session.todos from the previous assistant snapshot', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-rewind-todo-'))
    const cwd = mkdtempSync(join(tmpdir(), 'raven-rewind-todo-cwd-'))
    const history = createFileHistory('sess_todo', home)
    history.beginTurn()
    history.endTurn()
    const store = createMemoryStore()
    const sess = sessionOf({ id: 'sess_todo', cwd, todos: [{ text: 'b', status: 'done' }] })
    await store.createSession(sess)
    const messages: Message[] = [
      user('u1', 'first', 1),
      {
        id: 'a1',
        role: 'assistant',
        blocks: [{ type: 'text', text: 'ok' }],
        createdAt: 2,
        checkpoint: { todoSnapshot: [{ text: 'a', status: 'pending' }], dirty: false },
      },
      user('u2', 'second', 3),
      assistant('a2', 'later', 4),
    ]
    const result = await rewindLastTurn({
      fileHistory: history,
      messages,
      store,
      sessionId: sess.id,
      session: sess,
    })
    expect(result.ok).toBe(true)
    expect(result.messages.map((msg) => msg.id)).toEqual(['u1', 'a1'])
    expect(sess.todos).toEqual([{ text: 'a', status: 'pending' }])
    const loaded = await store.loadSession(sess.id)
    expect(loaded.session.todos).toEqual([{ text: 'a', status: 'pending' }])
    expect(JSON.parse(readFileSync(todoJsonPath(cwd), 'utf8'))).toEqual([
      { text: 'a', status: 'pending' },
    ])
  })

  test('legacy remaining assistant without checkpoint leaves todos', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-rewind-legacy-'))
    const cwd = mkdtempSync(join(tmpdir(), 'raven-rewind-legacy-cwd-'))
    const history = createFileHistory('sess_legacy', home)
    history.beginTurn()
    history.endTurn()
    const store = createMemoryStore()
    const sess = sessionOf({
      id: 'sess_legacy',
      cwd,
      todos: [{ text: 'keep', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [user('u1', 'first', 1), assistant('a1', 'ok', 2), user('u2', 'drop', 3)]
    const result = await rewindLastTurn({
      fileHistory: history,
      messages,
      store,
      sessionId: sess.id,
      session: sess,
    })
    expect(result.ok).toBe(true)
    expect(sess.todos).toEqual([{ text: 'keep', status: 'pending' }])
    expect(existsSync(todoJsonPath(cwd))).toBe(false)
  })

  test('first-turn rewind with no remaining assistant clears todos', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-rewind-empty-'))
    const cwd = mkdtempSync(join(tmpdir(), 'raven-rewind-empty-cwd-'))
    const history = createFileHistory('sess_empty', home)
    history.beginTurn()
    history.endTurn()
    const store = createMemoryStore()
    const sess = sessionOf({
      id: 'sess_empty',
      cwd,
      todos: [{ text: 'gone', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [user('u1', 'only', 1), assistant('a1', 'ok', 2)]
    const result = await rewindLastTurn({
      fileHistory: history,
      messages,
      store,
      sessionId: sess.id,
      session: sess,
    })
    expect(result.ok).toBe(true)
    expect(result.messages).toEqual([])
    expect(sess.todos).toEqual([])
    expect(readFileSync(todoJsonPath(cwd), 'utf8')).toBe('[]\n')
  })

  test('no dropped messages does not restore todos', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-rewind-nodrop-'))
    const cwd = mkdtempSync(join(tmpdir(), 'raven-rewind-nodrop-cwd-'))
    const history = createFileHistory('sess_nodrop', home)
    history.beginTurn()
    history.endTurn()
    const store = createMemoryStore()
    const sess = sessionOf({
      id: 'sess_nodrop',
      cwd,
      todos: [{ text: 'keep', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [
      {
        id: 'a1',
        role: 'assistant',
        blocks: [{ type: 'text', text: 'ok' }],
        createdAt: 1,
        checkpoint: { todoSnapshot: [], dirty: false },
      },
    ]
    const result = await rewindLastTurn({
      fileHistory: history,
      messages,
      store,
      sessionId: sess.id,
      session: sess,
    })
    expect(result.ok).toBe(true)
    expect(sess.todos).toEqual([{ text: 'keep', status: 'pending' }])
  })

  test('upsert fail after undo leaves memory todos and does not un-compact', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-rewind-upsert-'))
    const cwd = mkdtempSync(join(tmpdir(), 'raven-rewind-upsert-cwd-'))
    const path = join(cwd, 'keep.txt')
    writeFileSync(path, 'old\n')
    const history = createFileHistory('sess_upsert', home)
    history.beginTurn(['u2'])
    history.snapshot(path)
    writeFileSync(path, 'new\n')
    history.endTurn()
    const store = createMemoryStore()
    const sess = sessionOf({
      id: 'sess_upsert',
      cwd,
      todos: [{ text: 'b', status: 'done' }],
    })
    await store.createSession(sess)
    const orig = store.upsertSession.bind(store)
    store.upsertSession = async () => {
      throw new Error('disk full')
    }
    const messages: Message[] = [
      user('u1', 'first', 1),
      {
        id: 'a1',
        role: 'assistant',
        blocks: [{ type: 'text', text: 'ok' }],
        createdAt: 2,
        checkpoint: { todoSnapshot: [{ text: 'a', status: 'pending' }], dirty: false },
      },
      user('u2', 'second', 3),
    ]
    await store.persistUser(sess.id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(sess.id, messages[1] as Extract<Message, { role: 'assistant' }>)
    await store.persistUser(sess.id, messages[2] as Extract<Message, { role: 'user' }>)
    const result = await rewindLastTurn({
      fileHistory: history,
      messages,
      store,
      sessionId: sess.id,
      generation: 0,
      session: sess,
    })
    expect(result.ok).toBe(false)
    expect(result.notice).toBe('undo: restored 1; dropped 1 message; rewind persist failed')
    expect(result.messages.map((msg) => msg.id)).toEqual(['u1', 'a1'])
    expect(sess.todos).toEqual([{ text: 'b', status: 'done' }])
    store.upsertSession = orig
    const loaded = await store.loadSession(sess.id)
    expect(loaded.session.todos).toEqual([{ text: 'b', status: 'done' }])
    expect(loaded.messages.map((msg) => msg.id)).toEqual(['u1', 'a1'])
    expect(readFileSync(path, 'utf8')).toBe('old\n')
  })

  test('projection fail keeps restored todos and ok true', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-rewind-proj-'))
    const cwd = mkdtempSync(join(tmpdir(), 'raven-rewind-proj-cwd-'))
    writeFileSync(join(cwd, '.ravenclaw'), 'not-a-dir\n')
    const history = createFileHistory('sess_proj', home)
    history.beginTurn()
    history.endTurn()
    const store = createMemoryStore()
    const sess = sessionOf({
      id: 'sess_proj',
      cwd,
      todos: [{ text: 'b', status: 'done' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [
      user('u1', 'first', 1),
      {
        id: 'a1',
        role: 'assistant',
        blocks: [{ type: 'text', text: 'ok' }],
        createdAt: 2,
        checkpoint: { todoSnapshot: [{ text: 'a', status: 'pending' }], dirty: false },
      },
      user('u2', 'second', 3),
    ]
    const result = await rewindLastTurn({
      fileHistory: history,
      messages,
      store,
      sessionId: sess.id,
      session: sess,
    })
    expect(result.ok).toBe(true)
    expect(result.notice).toContain('todo.json write failed')
    expect(sess.todos).toEqual([{ text: 'a', status: 'pending' }])
  })
})

describe('rewindToCheckpoint', () => {
  const tempDirs: string[] = []
  const sessionIds: string[] = []
  let seq = 0

  afterEach(() => {
    while (sessionIds.length > 0) {
      const id = sessionIds.pop()
      if (id) exitSessionWorktree(id, 'remove', true)
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  function nextSession(): string {
    const id = `sess_rewind_job_${Date.now()}_${seq++}`
    sessionIds.push(id)
    return id
  }

  function initGitRepo(dir: string): void {
    const run = (args: string[]) => {
      const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
      expect(result.status).toBe(0)
    }
    run(['init'])
    run(['config', 'user.email', 'test@example.com'])
    run(['config', 'user.name', 'Test'])
    run(['config', 'commit.gpgsign', 'false'])
    run(['commit', '--allow-empty', '-m', 'init'])
  }

  /** A lock that appears once the rewind is stored, so that only the reset itself fails. */
  function failResetAfterPersist(
    store: SessionStore,
    worktree: string,
    seen?: (opts: Parameters<SessionStore['recordCompactAndUpsertSession']>[0]) => void,
  ): void {
    const orig = store.recordCompactAndUpsertSession.bind(store)
    store.recordCompactAndUpsertSession = async (opts) => {
      seen?.(opts)
      await orig(opts)
      writeFileSync(resolve(worktree, git(worktree, ['rev-parse', '--git-path', 'index.lock'])), '')
    }
  }

  function git(cwd: string, args: string[]): string {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
    expect(result.status).toBe(0)
    return result.stdout.trim()
  }

  function defaultModel(id = 'dummy'): ModelProfile {
    return {
      id,
      contextWindow: 32_000,
      reserveOutputTokens: 3_200,
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      cacheReadUsdPerMTok: 0,
      cacheWriteUsdPerMTok: 0,
      supportsThinking: false,
    }
  }

  function defaultCompact(over: Partial<CompactPolicy> = {}): CompactPolicy {
    return {
      enabled: true,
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
      ...over,
    }
  }

  function createFakeProvider(scripts: ProviderChunk[][]): Provider {
    const queue = [...scripts]
    return {
      id: 'fake',
      apiMode: 'openai_compat',
      profile(model: string) {
        return defaultModel(model)
      },
      async *stream(_req, signal) {
        const script = queue.shift() ?? [{ type: 'stop' as const, reason: null }]
        for (const chunk of script) {
          if (signal.aborted) return
          yield chunk
        }
      },
    }
  }

  async function drain(gen: AsyncGenerator<StreamEvent, import('../types').RoundEnd>) {
    const events: StreamEvent[] = []
    while (true) {
      const next = await gen.next()
      if (next.done) return { events, result: next.value }
      events.push(next.value)
    }
  }

  function sessionRecord(over: Partial<SessionRecord> = {}): SessionRecord {
    return {
      id: 'sess_rewind_job',
      createdAt: 1,
      updatedAt: 1,
      cwd: TEST_DIR,
      model: 'dummy',
      permissionMode: 'default',
      compactGeneration: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      funding: 'byok',
      ...over,
    }
  }

  test('two committed turns, rewind once: HEAD is the first checkpoint sha and todos match', async () => {
    // enter job, write+commit turn1 with todos [a], write+commit turn2 with todos [a,b]
    // rewindLast → HEAD === turn1 sha, session.todos === [a], last user/assistant of turn2 gone
    const cwd = tempDir('ravenclaw-rewind-ckpt-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    expect(entered.job).toBeDefined()
    const job = entered.job!
    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      jobAutoCommit: true,
      todos: [{ text: 'a', status: 'pending' }],
    })
    await store.createSession(sess)
    const engine = await createSessionEngine({
      session: sess,
      provider: createFakeProvider([
        [
          { type: 'text_delta', text: 'one' },
          { type: 'stop', reason: 'end' },
        ],
        [
          { type: 'text_delta', text: 'two' },
          { type: 'stop', reason: 'end' },
        ],
      ]),
      store,
      tools: [],
      compact: defaultCompact({ enabled: false }),
      model: defaultModel(),
      maxRounds: 8,
      bare: true,
      async askUser() {
        return 'deny'
      },
    })

    writeFileSync(join(job.worktreePath, 't1.txt'), 'turn1\n')
    const first = await drain(engine.submitMessage('first'))
    expect(first.result).toEqual({ reason: 'completed' })
    const turn1Sha = git(job.worktreePath, ['rev-parse', 'HEAD'])

    engine.session.todos = [
      { text: 'a', status: 'pending' },
      { text: 'b', status: 'pending' },
    ]
    writeFileSync(join(job.worktreePath, 't2.txt'), 'turn2\n')
    const second = await drain(engine.submitMessage('second'))
    expect(second.result).toEqual({ reason: 'completed' })
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).not.toBe(turn1Sha)

    const result = await engine.rewindLast()
    expect(result.ok).toBe(true)
    expect(result.droppedText).toBe('second')
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).toBe(turn1Sha)
    expect(engine.session.todos).toEqual([{ text: 'a', status: 'pending' }])
    const loaded = await store.loadSession(id)
    expect(loaded.session.todos).toEqual([{ text: 'a', status: 'pending' }])
    expect(loaded.messages.map((msg) => msg.role)).toEqual(['user', 'assistant'])
    const userText = loaded.messages[0]?.blocks[0]
    expect(userText && userText.type === 'text' ? userText.text : undefined).toBe('first')
  })

  test('rewindLast returns droppedText and refuses when a pending ask exists', async () => {
    const cwd = tempDir('ravenclaw-rewind-dropped-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    expect(entered.job).toBeDefined()
    const job = entered.job!
    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      jobAutoCommit: true,
      todos: [{ text: 'a', status: 'pending' }],
    })
    await store.createSession(sess)
    const engine = await createSessionEngine({
      session: sess,
      provider: createFakeProvider([
        [
          { type: 'text_delta', text: 'one' },
          { type: 'stop', reason: 'end' },
        ],
        [
          { type: 'text_delta', text: 'two' },
          { type: 'stop', reason: 'end' },
        ],
      ]),
      store,
      tools: [],
      compact: defaultCompact({ enabled: false }),
      model: defaultModel(),
      maxRounds: 8,
      bare: true,
      async askUser() {
        return 'deny'
      },
    })

    writeFileSync(join(job.worktreePath, 't1.txt'), 'turn1\n')
    const first = await drain(engine.submitMessage('first'))
    expect(first.result).toEqual({ reason: 'completed' })

    engine.session.todos = [
      { text: 'a', status: 'pending' },
      { text: 'b', status: 'pending' },
    ]
    writeFileSync(join(job.worktreePath, 't2.txt'), 'turn2\n')
    const second = await drain(engine.submitMessage('second prompt'))
    expect(second.result).toEqual({ reason: 'completed' })

    const ok = await engine.rewindLast()
    expect(ok.ok).toBe(true)
    expect(ok.droppedText).toBe('second prompt')

    await store.upsertPendingAsk({
      callId: 'parked',
      sessionId: engine.session.id,
      kind: 'leftover',
      tool: 'Bash',
      message: 'Bash?',
      input: { command: 'ls' },
      createdAt: Date.now(),
    })
    const refused = await engine.rewindLast()
    expect(refused).toEqual({ ok: false, notice: 'pending permission ask' })
  })

  test('rewinds to baseCommitSha when no earlier checkpoint remains', async () => {
    const cwd = tempDir('ravenclaw-rewind-base-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    writeFileSync(join(job.worktreePath, 'extra.txt'), 'later\n')
    const commit = spawnSync('git', ['add', '-A'], { cwd: job.worktreePath, encoding: 'utf8' })
    expect(commit.status).toBe(0)
    expect(spawnSync('git', ['commit', '-m', 'later'], { cwd: job.worktreePath, encoding: 'utf8' }).status).toBe(0)
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).not.toBe(job.baseCommitSha)

    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      todos: [{ text: 'gone', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [
      user('u1', 'only', 1),
      assistant('a1', 'ok', 2),
    ]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)

    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(true)
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).toBe(job.baseCommitSha)
    expect(sess.todos).toEqual([])
    expect(result.messages).toEqual([])
  })

  test('reset failure after persist keeps the drop, sets jobError, and does not apply todos', async () => {
    const cwd = tempDir('ravenclaw-rewind-reset-fail-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      todos: [{ text: 'keep', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [user('u1', 'only', 1), assistant('a1', 'ok', 2)]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)
    const inactivated: string[] = []
    failResetAfterPersist(store, job.worktreePath, (opts) => inactivated.push(...opts.inactivatedIds))

    const headBefore = git(job.worktreePath, ['rev-parse', 'HEAD'])
    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(false)
    expect(result.notice.startsWith('rewind reset failed:')).toBe(true)
    expect(result.messages.map((msg) => msg.id)).toEqual([])
    expect(inactivated).toEqual(['u1', 'a1'])
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).toBe(headBefore)
    expect(sess.todos).toEqual([{ text: 'keep', status: 'pending' }])
    expect(sess.jobError?.startsWith('rewind reset failed:')).toBe(true)
    const loaded = await store.loadSession(id)
    expect(loaded.messages.map((msg) => msg.id)).toEqual([])
    expect(loaded.session.jobError?.startsWith('rewind reset failed:')).toBe(true)
  })

  test('persist fail leaves HEAD and original messages and does not set jobError', async () => {
    const cwd = tempDir('ravenclaw-rewind-persist-fail-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    writeFileSync(join(job.worktreePath, 'extra.txt'), 'later\n')
    expect(spawnSync('git', ['add', '-A'], { cwd: job.worktreePath, encoding: 'utf8' }).status).toBe(0)
    expect(
      spawnSync('git', ['commit', '-m', 'later'], { cwd: job.worktreePath, encoding: 'utf8' }).status,
    ).toBe(0)
    const laterSha = git(job.worktreePath, ['rev-parse', 'HEAD'])
    expect(laterSha).not.toBe(job.baseCommitSha)

    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      todos: [{ text: 'keep', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [user('u1', 'only', 1), assistant('a1', 'ok', 2)]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)
    store.recordCompactAndUpsertSession = async () => {
      throw new Error('disk full')
    }

    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(false)
    expect(result.notice).toStartWith('rewind persist failed; commits saved as refs/raven/rewind/')
    expect(result.messages).toBe(messages)
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).toBe(laterSha)
    expect(sess.todos).toEqual([{ text: 'keep', status: 'pending' }])
    expect(sess.jobError).toBeUndefined()
    expect(sess.job?.pendingResetSha).toBeUndefined()
    const loaded = await store.loadSession(id)
    expect(loaded.messages.map((msg) => msg.id)).toEqual(['u1', 'a1'])
    expect(loaded.session.jobError).toBeUndefined()
  })

  test('combined compact+flag throw does not git reset and leaves originals unflagged', async () => {
    const cwd = tempDir('ravenclaw-rewind-combined-throw-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    writeFileSync(join(job.worktreePath, 'extra.txt'), 'later\n')
    expect(spawnSync('git', ['add', '-A'], { cwd: job.worktreePath, encoding: 'utf8' }).status).toBe(0)
    expect(
      spawnSync('git', ['commit', '-m', 'later'], { cwd: job.worktreePath, encoding: 'utf8' }).status,
    ).toBe(0)
    const laterSha = git(job.worktreePath, ['rev-parse', 'HEAD'])
    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      todos: [{ text: 'keep', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [user('u1', 'only', 1), assistant('a1', 'ok', 2)]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)
    store.recordCompactAndUpsertSession = async () => {
      throw new Error('disk full')
    }
    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(false)
    expect(result.notice).toStartWith('rewind persist failed; commits saved as refs/raven/rewind/')
    expect(result.messages).toBe(messages)
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).toBe(laterSha)
    expect(sess.job?.pendingResetSha).toBeUndefined()
    const loaded = await store.loadSession(id)
    expect(loaded.messages.map((msg) => msg.id)).toEqual(['u1', 'a1'])
    expect(loaded.session.job?.pendingResetSha).toBeUndefined()
  })

  test('recordCompactAndUpsertSession runs while HEAD is still the later sha', async () => {
    const cwd = tempDir('ravenclaw-rewind-persist-order-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    writeFileSync(join(job.worktreePath, 'extra.txt'), 'later\n')
    expect(spawnSync('git', ['add', '-A'], { cwd: job.worktreePath, encoding: 'utf8' }).status).toBe(0)
    expect(
      spawnSync('git', ['commit', '-m', 'later'], { cwd: job.worktreePath, encoding: 'utf8' }).status,
    ).toBe(0)
    const laterSha = git(job.worktreePath, ['rev-parse', 'HEAD'])

    const store = createMemoryStore()
    const sess = sessionRecord({ id, cwd: job.worktreePath, job })
    await store.createSession(sess)
    const messages: Message[] = [user('u1', 'only', 1), assistant('a1', 'ok', 2)]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)
    const headsDuringPersist: string[] = []
    const orig = store.recordCompactAndUpsertSession.bind(store)
    store.recordCompactAndUpsertSession = async (opts) => {
      headsDuringPersist.push(git(job.worktreePath, ['rev-parse', 'HEAD']))
      return orig(opts)
    }

    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(true)
    expect(headsDuringPersist).toEqual([laterSha])
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).toBe(job.baseCommitSha)
  })

  test('writes pendingResetSha after compact and before reset, and clears it after success', async () => {
    const cwd = tempDir('ravenclaw-rewind-flag-order-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    writeFileSync(join(job.worktreePath, 'extra.txt'), 'later\n')
    expect(spawnSync('git', ['add', '-A'], { cwd: job.worktreePath, encoding: 'utf8' }).status).toBe(0)
    expect(
      spawnSync('git', ['commit', '-m', 'later'], { cwd: job.worktreePath, encoding: 'utf8' }).status,
    ).toBe(0)
    const laterSha = git(job.worktreePath, ['rev-parse', 'HEAD'])

    const store = createMemoryStore()
    const sess = sessionRecord({ id, cwd: job.worktreePath, job })
    await store.createSession(sess)
    const messages: Message[] = [user('u1', 'only', 1), assistant('a1', 'ok', 2)]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)
    const flags: Array<string | undefined> = []
    const heads: string[] = []
    const orig = store.recordCompactAndUpsertSession.bind(store)
    store.recordCompactAndUpsertSession = async (opts) => {
      flags.push(opts.session.job?.pendingResetSha)
      heads.push(git(job.worktreePath, ['rev-parse', 'HEAD']))
      return orig(opts)
    }

    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(true)
    expect(flags[0]).toBe(job.baseCommitSha)
    expect(heads[0]).toBe(laterSha)
    expect(sess.job?.pendingResetSha).toBeUndefined()
    const loaded = await store.loadSession(id)
    expect(loaded.session.job?.pendingResetSha).toBeUndefined()
  })

  test('reset fail keeps pendingResetSha', async () => {
    const cwd = tempDir('ravenclaw-rewind-flag-keep-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    const store = createMemoryStore()
    const sess = sessionRecord({ id, cwd: job.worktreePath, job })
    await store.createSession(sess)
    const messages: Message[] = [user('u1', 'only', 1), assistant('a1', 'ok', 2)]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)

    failResetAfterPersist(store, job.worktreePath)
    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(false)
    expect(sess.job?.pendingResetSha).toBe(job.baseCommitSha)
    const loaded = await store.loadSession(id)
    expect(loaded.session.job?.pendingResetSha).toBe(job.baseCommitSha)
  })

  test('job rewind skips a sha-less last assistant and uses the earlier git checkpoint', async () => {
    const cwd = tempDir('ravenclaw-rewind-skip-shaless-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    writeFileSync(join(job.worktreePath, 'extra.txt'), 'later\n')
    expect(spawnSync('git', ['add', '-A'], { cwd: job.worktreePath, encoding: 'utf8' }).status).toBe(0)
    expect(
      spawnSync('git', ['commit', '-m', 'later'], { cwd: job.worktreePath, encoding: 'utf8' }).status,
    ).toBe(0)
    const laterSha = git(job.worktreePath, ['rev-parse', 'HEAD'])
    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      todos: [{ text: 'later', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [
      user('u1', 'first', 1),
      {
        id: 'a1',
        role: 'assistant',
        blocks: [{ type: 'text', text: 'ok' }],
        createdAt: 2,
        checkpoint: {
          commitSha: job.baseCommitSha,
          todoSnapshot: [{ text: 'a', status: 'pending' }],
          dirty: false,
        },
      },
      user('u2', 'second', 3),
      {
        id: 'a2',
        role: 'assistant',
        blocks: [{ type: 'text', text: 'later' }],
        createdAt: 4,
        checkpoint: { todoSnapshot: [{ text: 'b', status: 'done' }], dirty: false },
      },
      user('u3', 'third', 5),
      assistant('a3', 'drop me', 6),
    ]
    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(true)
    expect(result.messages.map((msg) => msg.id)).toEqual(['u1', 'a1', 'u2', 'a2'])
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).toBe(job.baseCommitSha)
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).not.toBe(laterSha)
    expect(sess.todos).toEqual([{ text: 'a', status: 'pending' }])
  })

  test('successful rewind clears session.jobError', async () => {
    const cwd = tempDir('ravenclaw-rewind-clear-err-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    writeFileSync(join(job.worktreePath, 'extra.txt'), 'later\n')
    expect(spawnSync('git', ['add', '-A'], { cwd: job.worktreePath, encoding: 'utf8' }).status).toBe(0)
    expect(
      spawnSync('git', ['commit', '-m', 'later'], { cwd: job.worktreePath, encoding: 'utf8' }).status,
    ).toBe(0)
    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      jobError: 'prior rewind fail',
      todos: [{ text: 'gone', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [user('u1', 'only', 1), assistant('a1', 'ok', 2)]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)

    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(true)
    expect(sess.jobError).toBeUndefined()
    const loaded = await store.loadSession(id)
    expect(loaded.session.jobError).toBeUndefined()
  })

  test('persistAssistant and persistToolCalls write checkpoint_json', async () => {
    const dir = tempDir('ravenclaw-ckpt-sql-')
    const store = createSqliteStore(join(dir, 'state.db')) as SessionStore & { close(): void }
    const sess = sessionRecord({ id: 's1' })
    await store.createSession(sess)
    const textOnly: Extract<Message, { role: 'assistant' }> = {
      id: 'a1',
      role: 'assistant',
      blocks: [{ type: 'text', text: 'ok' }],
      createdAt: 1,
      checkpoint: {
        commitSha: 'abc123',
        todoSnapshot: [{ text: 'a', status: 'pending' }],
        dirty: false,
      },
    }
    await store.persistAssistant('s1', textOnly)
    const withTools: Extract<Message, { role: 'assistant' }> = {
      id: 'a2',
      role: 'assistant',
      blocks: [{ type: 'tool_use', id: 'c1', name: 'Echo', input: {} }],
      createdAt: 2,
    }
    await store.persistToolCalls('s1', withTools)
    withTools.checkpoint = {
      commitSha: 'def456',
      todoSnapshot: [{ text: 'b', status: 'done' }],
      dirty: true,
    }
    await store.persistToolCalls('s1', withTools)
    const loaded = await store.loadSession('s1')
    const asst1 = loaded.messages.find((msg) => msg.id === 'a1')
    const asst2 = loaded.messages.find((msg) => msg.id === 'a2')
    expect(asst1 && asst1.role === 'assistant' ? asst1.checkpoint : undefined).toEqual(
      textOnly.checkpoint,
    )
    expect(asst2 && asst2.role === 'assistant' ? asst2.checkpoint : undefined).toEqual(
      withTools.checkpoint,
    )
    store.close()
  })

  test('successful job rewind writes project todo.json from the restored snapshot', async () => {
    const cwd = tempDir('ravenclaw-rewind-todo-proj-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    const project = getSessionWorktree(id)?.originalCwd ?? cwd
    mkdirSync(join(project, '.ravenclaw'), { recursive: true })
    writeFileSync(
      todoJsonPath(project),
      `${JSON.stringify([{ text: 'later', status: 'pending' }], null, 2)}\n`,
      'utf8',
    )
    writeFileSync(join(job.worktreePath, 'extra.txt'), 'later\n')
    expect(spawnSync('git', ['add', '-A'], { cwd: job.worktreePath, encoding: 'utf8' }).status).toBe(0)
    expect(
      spawnSync('git', ['commit', '-m', 'later'], { cwd: job.worktreePath, encoding: 'utf8' }).status,
    ).toBe(0)

    const store = createMemoryStore()
    const snapshot = [{ text: 'a', status: 'pending' as const }]
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      todos: [{ text: 'later', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [
      user('u1', 'first', 1),
      {
        id: 'a1',
        role: 'assistant',
        blocks: [{ type: 'text', text: 'ok' }],
        createdAt: 2,
        checkpoint: {
          commitSha: job.baseCommitSha,
          todoSnapshot: snapshot,
          dirty: false,
        },
      },
      user('u2', 'second', 3),
      assistant('a2', 'later', 4),
    ]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)
    await store.persistUser(id, messages[2] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[3] as Extract<Message, { role: 'assistant' }>)

    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(true)
    expect(sess.todos).toEqual(snapshot)
    expect(readFileSync(todoJsonPath(project), 'utf8')).toBe(`${JSON.stringify(snapshot, null, 2)}\n`)
    expect(existsSync(todoJsonPath(job.worktreePath))).toBe(false)
  })

  test('empty snapshot writes [] to project todo.json', async () => {
    const cwd = tempDir('ravenclaw-rewind-todo-empty-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    const project = getSessionWorktree(id)?.originalCwd ?? cwd
    mkdirSync(join(project, '.ravenclaw'), { recursive: true })
    writeFileSync(
      todoJsonPath(project),
      `${JSON.stringify([{ text: 'gone', status: 'pending' }], null, 2)}\n`,
      'utf8',
    )
    writeFileSync(join(job.worktreePath, 'extra.txt'), 'later\n')
    expect(spawnSync('git', ['add', '-A'], { cwd: job.worktreePath, encoding: 'utf8' }).status).toBe(0)
    expect(
      spawnSync('git', ['commit', '-m', 'later'], { cwd: job.worktreePath, encoding: 'utf8' }).status,
    ).toBe(0)

    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      todos: [{ text: 'gone', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [user('u1', 'only', 1), assistant('a1', 'ok', 2)]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)

    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(true)
    expect(sess.todos).toEqual([])
    expect(readFileSync(todoJsonPath(project), 'utf8')).toBe('[]\n')
  })

  test('todo.json write failure does not undo persist or reset', async () => {
    const cwd = tempDir('ravenclaw-rewind-todo-fail-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    const project = getSessionWorktree(id)?.originalCwd ?? cwd
    // enterSessionWorktree already created <project>/.ravenclaw/ as a directory
    // (worktrees live under it), so a file at that path cannot be the I/O stub.
    mkdirSync(todoJsonPath(project), { recursive: true })
    writeFileSync(join(job.worktreePath, 'extra.txt'), 'later\n')
    expect(spawnSync('git', ['add', '-A'], { cwd: job.worktreePath, encoding: 'utf8' }).status).toBe(0)
    expect(
      spawnSync('git', ['commit', '-m', 'later'], { cwd: job.worktreePath, encoding: 'utf8' }).status,
    ).toBe(0)

    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      todos: [{ text: 'gone', status: 'pending' }],
    })
    await store.createSession(sess)
    const messages: Message[] = [user('u1', 'only', 1), assistant('a1', 'ok', 2)]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)

    const result = await rewindToCheckpoint({ session: sess, messages, store })
    expect(result.ok).toBe(true)
    expect(result.notice).toContain('todo.json write failed')
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).toBe(job.baseCommitSha)
    expect(sess.todos).toEqual([])
    expect(sess.jobError).toBeUndefined()
    const loaded = await store.loadSession(id)
    expect(loaded.messages.map((msg) => msg.id)).toEqual([])
    expect(loaded.session.jobError).toBeUndefined()
  })

  test('maybeFinishRewindReset is a no-op without the flag and does not move HEAD', async () => {
    const cwd = tempDir('ravenclaw-finish-noop-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    const later = git(job.worktreePath, ['rev-parse', 'HEAD'])
    const store = createMemoryStore()
    const sess = sessionRecord({ id, cwd: job.worktreePath, job })
    await store.createSession(sess)
    const out = await maybeFinishRewindReset({ session: sess, store })
    expect(out).toEqual({ ran: false, ok: true })
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).toBe(later)
  })

  test('maybeFinishRewindReset resets to the flag sha and clears it', async () => {
    const cwd = tempDir('ravenclaw-finish-ok-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    writeFileSync(join(job.worktreePath, 'extra.txt'), 'later\n')
    expect(spawnSync('git', ['add', '-A'], { cwd: job.worktreePath, encoding: 'utf8' }).status).toBe(0)
    expect(
      spawnSync('git', ['commit', '-m', 'later'], { cwd: job.worktreePath, encoding: 'utf8' }).status,
    ).toBe(0)
    job.pendingResetSha = job.baseCommitSha
    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      todos: [{ text: 'later', status: 'pending' }],
    })
    await store.createSession(sess)
    const checkpoint = { commitSha: job.baseCommitSha, todoSnapshot: [{ text: 'early', status: 'done' as const }], dirty: false }
    const messages: Message[] = [
      user('u0', 'first', 1),
      { ...assistant('a0', 'ok', 2), checkpoint },
    ]
    await store.persistUser(id, messages[0] as Extract<Message, { role: 'user' }>)
    await store.persistAssistant(id, messages[1] as Extract<Message, { role: 'assistant' }>)

    const out = await maybeFinishRewindReset({ session: sess, store, messages })
    expect(out.ran).toBe(true)
    expect(out.ok).toBe(true)
    expect(git(job.worktreePath, ['rev-parse', 'HEAD'])).toBe(job.baseCommitSha)
    expect(sess.job?.pendingResetSha).toBeUndefined()
    expect(sess.todos).toEqual([{ text: 'early', status: 'done' }])
    expect(sess.jobError).toBeUndefined()
  })

  test('maybeFinishRewindReset reset-fail keeps the flag and does not apply todos', async () => {
    const cwd = tempDir('ravenclaw-finish-fail-')
    initGitRepo(cwd)
    const id = nextSession()
    const entered = enterSessionWorktree(id, cwd)
    expect(entered.ok).toBe(true)
    const job = entered.job!
    job.pendingResetSha = 'not-a-real-commit-sha'
    const store = createMemoryStore()
    const sess = sessionRecord({
      id,
      cwd: job.worktreePath,
      job,
      todos: [{ text: 'keep', status: 'pending' }],
    })
    await store.createSession(sess)
    const out = await maybeFinishRewindReset({ session: sess, store })
    expect(out.ran).toBe(true)
    expect(out.ok).toBe(false)
    expect(out.notice?.startsWith('rewind reset failed:')).toBe(true)
    expect(sess.job?.pendingResetSha).toBe('not-a-real-commit-sha')
    expect(sess.todos).toEqual([{ text: 'keep', status: 'pending' }])
    expect(sess.jobError?.startsWith('rewind reset failed:')).toBe(true)
  })
})
