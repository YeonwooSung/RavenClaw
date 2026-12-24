import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PersistError, type Message, type SessionRecord, type SessionStore } from '../types'
import { INCOMPLETE_TEXT } from '../loop/pairing'
import { createMemoryStore } from './memory-store'
import { searchMessages } from './search'
import { registerBranchStoreTests } from './branch-store-tests'
import { createSqliteStore, searchSessionStore, sqliteStoreDatabase } from './sqlite-store'

type ClosableStore = SessionStore & { close(): void }

const tempDirs: string[] = []
const stores: ClosableStore[] = []

afterEach(() => {
  while (stores.length > 0) {
    const store = stores.pop()
    try {
      store?.close()
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ravenclaw-sqlite-'))
  tempDirs.push(dir)
  return join(dir, 'state.db')
}

function openStore(path = tempDbPath()): ClosableStore {
  const store = createSqliteStore(path) as ClosableStore
  stores.push(store)
  return store
}

function session(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 's1',
    createdAt: 1,
    updatedAt: 1,
    cwd: '/tmp',
    model: 'dummy',
    permissionMode: 'default',
    compactGeneration: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    funding: 'byok',
    ...over,
  }
}

describe('createSqliteStore', () => {
  test('fresh install uses WAL and schema_version 13', () => {
    const path = tempDbPath()
    openStore(path)
    const db = new Database(path, { readonly: true })
    try {
      const journal = db.query('PRAGMA journal_mode').get() as { journal_mode: string }
      expect(journal.journal_mode.toLowerCase()).toBe('wal')
      const version = db
        .query("SELECT value FROM meta WHERE key = 'schema_version'")
        .get() as { value: string }
      expect(version.value).toBe('13')
      expect(
        db
          .query("SELECT 1 AS ok FROM sqlite_master WHERE name = 'messages_fts'")
          .get(),
      ).toBeTruthy()
      expect(
        db.query("SELECT 1 AS ok FROM sqlite_master WHERE name = 'agent_mail'").get(),
      ).toBeTruthy()
      expect(
        db.query("SELECT 1 AS ok FROM sqlite_master WHERE name = 'session_locks'").get(),
      ).toBeTruthy()
    } finally {
      db.close()
    }
  })

  test('lastEnd, jobError, and followup round-trip through upsertSession', async () => {
    const store = openStore()
    await store.createSession(
      session({
        lastEnd: { reason: 'cancelled' },
        jobError: 'git commit failed',
        followup: 'run tests',
      }),
    )
    const loaded = await store.loadSession('s1')
    expect(loaded.session.lastEnd).toEqual({ reason: 'cancelled' })
    expect(loaded.session.jobError).toBe('git commit failed')
    expect(loaded.session.followup).toBe('run tests')
    loaded.session.lastEnd = { reason: 'tool_stalled' }
    await store.upsertSession(loaded.session)
    expect((await store.loadSession('s1')).session.lastEnd).toEqual({ reason: 'tool_stalled' })
    for (const reason of ['verification_failed', 'completed_unverified'] as const) {
      loaded.session.lastEnd = { reason }
      await store.upsertSession(loaded.session)
      expect((await store.loadSession('s1')).session.lastEnd).toEqual({ reason })
    }
    delete loaded.session.jobError
    delete loaded.session.followup
    loaded.session.lastEnd = { reason: 'completed' }
    await store.upsertSession(loaded.session)
    const again = await store.loadSession('s1')
    expect(again.session.lastEnd).toEqual({ reason: 'completed' })
    expect(again.session.jobError).toBeUndefined()
    expect(again.session.followup).toBeUndefined()
  })

  test('job pendingResetSha survives sqlite upsert and loadSession', async () => {
    const store = openStore()
    await store.createSession(
      session({
        job: {
          baseBranch: 'main',
          shadowBranch: 'raven/s',
          baseCommitSha: 'abc123',
          worktreePath: '/tmp/wt',
          pendingResetSha: 'def456',
        },
      }),
    )
    const loaded = await store.loadSession('s1')
    expect(loaded.session.job?.pendingResetSha).toBe('def456')
    loaded.session.job = { ...loaded.session.job!, pendingResetSha: 'ghi789' }
    await store.upsertSession(loaded.session)
    const again = await store.loadSession('s1')
    expect(again.session.job?.pendingResetSha).toBe('ghi789')
  })

  test('loadSession prefers non-empty pending_reset_sha column over job_json', async () => {
    const store = openStore()
    await store.createSession(
      session({
        job: {
          baseBranch: 'main',
          shadowBranch: 'raven/s',
          baseCommitSha: 'abc123',
          worktreePath: '/tmp/wt',
          pendingResetSha: 'from-json',
        },
      }),
    )
    const db = sqliteStoreDatabase(store)!
    db.query(`UPDATE sessions SET pending_reset_sha = ?, job_json = ? WHERE id = ?`).run(
      'from-column',
      JSON.stringify({
        baseBranch: 'main',
        shadowBranch: 'raven/s',
        baseCommitSha: 'abc123',
        worktreePath: '/tmp/wt',
      }),
      's1',
    )
    const loaded = await store.loadSession('s1')
    expect(loaded.session.job?.pendingResetSha).toBe('from-column')
  })

  test('loadSession falls back to job_json when pending_reset_sha is null', async () => {
    const store = openStore()
    await store.createSession(
      session({
        job: {
          baseBranch: 'main',
          shadowBranch: 'raven/s',
          baseCommitSha: 'abc123',
          worktreePath: '/tmp/wt',
          pendingResetSha: 'from-json',
        },
      }),
    )
    const db = sqliteStoreDatabase(store)!
    db.query(`UPDATE sessions SET pending_reset_sha = NULL WHERE id = ?`).run('s1')
    const loaded = await store.loadSession('s1')
    expect(loaded.session.job?.pendingResetSha).toBe('from-json')
  })

  test('updateSessionTodos writes todos without pairing messages', async () => {
    const store = openStore()
    await store.createSession(session())
    await store.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'todos' }],
      createdAt: 1,
    })
    await store.persistToolCalls('s1', {
      id: 'a1',
      role: 'assistant',
      blocks: [{ type: 'tool_use', id: 'td', name: 'TodoWrite', input: { items: [] } }],
      createdAt: 2,
    })
    await store.updateSessionTodos('s1', [{ text: 'alpha', status: 'pending' }])
    const raw = store.loadMessages ? await store.loadMessages('s1') : []
    expect(raw.filter((msg) => msg.role === 'tool')).toEqual([])
    const listed = (await store.listSessions()).find((row) => row.id === 's1')
    expect(listed?.todos).toEqual([{ text: 'alpha', status: 'pending' }])
  })

  test('updateSessionTitle leaves the rest of the row as another process wrote it', async () => {
    for (const store of [openStore(), createMemoryStore()]) {
      await store.createSession(session())
      await store.upsertSession(session({ title: 'Old', compactGeneration: 4, todos: [{ text: 'alpha', status: 'pending' }] }))
      await store.updateSessionTitle('s1', 'New')
      const loaded = (await store.loadSession('s1')).session
      expect(loaded).toMatchObject({ title: 'New', compactGeneration: 4, todos: [{ text: 'alpha', status: 'pending' }] })
      expect(loaded.updatedAt).toBeGreaterThan(session().updatedAt)
      await expect(store.updateSessionTitle('nope', 'New')).rejects.toThrow('session not found')
    }
  })

  test('session todos_json round-trips through create, upsert, and load', async () => {
    const store = openStore()
    await store.createSession(
      session({ todos: [{ id: 't1', text: 'alpha', status: 'pending' }] }),
    )
    const created = await store.loadSession('s1')
    expect(created.session.todos).toEqual([{ id: 't1', text: 'alpha', status: 'pending' }])
    created.session.todos = [{ text: 'beta', status: 'done' }]
    await store.upsertSession(created.session)
    const loaded = await store.loadSession('s1')
    expect(loaded.session.todos).toEqual([{ text: 'beta', status: 'done' }])
  })

  test('persistAssistant round-trips a sha-less todo snapshot', async () => {
    const store = openStore()
    await store.createSession(session())
    const textOnly: Extract<Message, { role: 'assistant' }> = {
      id: 'a1',
      role: 'assistant',
      blocks: [{ type: 'text', text: 'ok' }],
      createdAt: 1,
      checkpoint: {
        todoSnapshot: [{ text: 'a', status: 'pending' }],
        dirty: false,
      },
    }
    await store.persistAssistant('s1', textOnly)
    const loaded = await store.loadSession('s1')
    const asst = loaded.messages.find((msg) => msg.id === 'a1')
    expect(asst && asst.role === 'assistant' ? asst.checkpoint : undefined).toEqual({
      todoSnapshot: [{ text: 'a', status: 'pending' }],
      dirty: false,
    })
    expect(
      asst && asst.role === 'assistant' ? asst.checkpoint?.commitSha : 'missing',
    ).toBeUndefined()
  })

  test('persistAssistant rejects tool_use; persistToolCalls rejects text-only', async () => {
    const store = openStore()
    await store.createSession(session())
    const withTools: Extract<Message, { role: 'assistant' }> = {
      id: 'a1',
      role: 'assistant',
      blocks: [{ type: 'tool_use', id: 'c1', name: 'Echo', input: {} }],
      createdAt: 1,
    }
    const textOnly: Extract<Message, { role: 'assistant' }> = {
      id: 'a2',
      role: 'assistant',
      blocks: [{ type: 'text', text: 'hi' }],
      createdAt: 2,
    }
    await expect(store.persistAssistant('s1', withTools)).rejects.toBeInstanceOf(Error)
    await expect(store.persistToolCalls('s1', textOnly)).rejects.toBeInstanceOf(Error)
  })

  test('same assistant id cannot be written by both persist methods', async () => {
    const store = openStore()
    await store.createSession(session())
    const textOnly: Extract<Message, { role: 'assistant' }> = {
      id: 'same',
      role: 'assistant',
      blocks: [{ type: 'text', text: 'hi' }],
      createdAt: 1,
    }
    const withTools: Extract<Message, { role: 'assistant' }> = {
      id: 'same',
      role: 'assistant',
      blocks: [{ type: 'tool_use', id: 'c1', name: 'Echo', input: {} }],
      createdAt: 1,
    }
    await store.persistAssistant('s1', textOnly)
    await expect(store.persistToolCalls('s1', withTools)).rejects.toBeInstanceOf(Error)
  })

  test('recordCompact inactivates ids; loadSession returns only active=1', async () => {
    const store = openStore()
    await store.createSession(session())
    await store.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'old' }],
      createdAt: 1,
    })
    await store.persistUser('s1', {
      id: 'u2',
      role: 'user',
      blocks: [{ type: 'text', text: 'new' }],
      createdAt: 2,
    })
    await store.recordCompact('s1', 3, 'sum', ['u1'])
    const loaded = await store.loadSession('s1')
    expect(loaded.session.compactGeneration).toBe(3)
    expect(loaded.messages.map((m) => m.id)).toEqual(['u2'])
  })

  test('listSessions lists child via parentSessionId; children are not replayed', async () => {
    const store = openStore()
    await store.createSession(session({ id: 'a', cwd: '/a', updatedAt: 3 }))
    await store.persistUser('a', {
      id: 'parent-u',
      role: 'user',
      blocks: [{ type: 'text', text: 'parent' }],
      createdAt: 1,
    })
    await store.createSession(
      session({ id: 'b', cwd: '/b', updatedAt: 2, parentSessionId: 'a' }),
    )
    await store.persistUser('b', {
      id: 'child-u',
      role: 'user',
      blocks: [{ type: 'text', text: 'child' }],
      createdAt: 2,
    })
    await store.createSession(session({ id: 'c', cwd: '/a', updatedAt: 1 }))

    const inA = await store.listSessions({ cwd: '/a' })
    expect(inA.map((s) => s.id)).toEqual(['a', 'c'])

    const children = await store.listSessions({ parentSessionId: 'a' })
    expect(children.map((s) => s.id)).toEqual(['b'])

    const roots = await store.listSessions({ parentSessionId: null })
    expect(roots.map((s) => s.id).sort()).toEqual(['a', 'c'])

    const limited = await store.listSessions({ cwd: '/a', limit: 1 })
    expect(limited.map((s) => s.id)).toEqual(['a'])

    const parentLoaded = await store.loadSession('a')
    expect(parentLoaded.messages.map((m) => m.id)).toEqual(['parent-u'])
  })

  test('withWrite serializes overlapping writes and retries busy/locked once', async () => {
    const store = openStore()
    let busyCalls = 0
    const value = await store.withWrite(async () => {
      busyCalls += 1
      if (busyCalls === 1) throw new PersistError('busy', 'busy')
      return 7
    })
    expect(value).toBe(7)
    expect(busyCalls).toBe(2)

    await expect(
      store.withWrite(async () => {
        throw new PersistError('corrupt', 'nope')
      }),
    ).rejects.toMatchObject({ code: 'corrupt' })

    const order: number[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = store.withWrite(async () => {
      order.push(1)
      await gate
      order.push(2)
    })
    const second = store.withWrite(async () => {
      order.push(3)
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual([1])
    release()
    await Promise.all([first, second])
    expect(order).toEqual([1, 2, 3])
  })

  test('permission rules round-trip at session scope', async () => {
    const store = openStore()
    await store.createSession(session())
    await store.setPermissionRules('s1', [
      { id: 'r1', sessionId: 's1', tool: 'Bash', spec: { cmd: 'ls' }, behavior: 'ask' },
    ])
    const rules = await store.listPermissionRules('s1')
    expect(rules).toHaveLength(1)
    expect(rules[0]).toEqual({
      id: 'r1',
      sessionId: 's1',
      tool: 'Bash',
      spec: { cmd: 'ls' },
      behavior: 'ask',
    })
    expect(await store.listPermissionRules('other')).toEqual([])

    await store.setPermissionRules('s1', [
      { id: 'r2', sessionId: 's1', tool: 'Edit', spec: {}, behavior: 'allow' },
    ])
    const replaced = await store.listPermissionRules('s1')
    expect(replaced.map((r) => r.id)).toEqual(['r2'])
  })

  test('loadSession persists durable incomplete for unpaired tool_use', async () => {
    const store = openStore()
    await store.createSession(session())
    await store.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'go' }],
      createdAt: 1,
    })
    await store.persistToolCalls('s1', {
      id: 'a1',
      role: 'assistant',
      blocks: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'echo hi' } }],
      createdAt: 2,
    })
    const loaded = await store.loadSession('s1')
    const tool = loaded.messages.find(
      (m): m is Extract<Message, { role: 'tool' }> => m.role === 'tool',
    )
    expect(tool?.toolUseId).toBe('c1')
    expect(tool?.ok).toBe(false)
    expect(tool?.blocks[0]?.text).toBe(INCOMPLETE_TEXT)

    const again = await store.loadSession('s1')
    const tools = again.messages.filter((m) => m.role === 'tool')
    expect(tools).toHaveLength(1)
  })

  test('loadMessages does not persist incomplete for unpaired tool_use', async () => {
    const store = openStore()
    await store.createSession(session())
    await store.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'go' }],
      createdAt: 1,
    })
    await store.persistToolCalls('s1', {
      id: 'a1',
      role: 'assistant',
      blocks: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'echo hi' } }],
      createdAt: 2,
    })
    const messages = await store.loadMessages!('s1')
    expect(messages.some((m) => m.role === 'tool')).toBe(false)

    const again = await store.loadMessages!('s1')
    expect(again.filter((m) => m.role === 'tool')).toHaveLength(0)
  })

  test('persist indexes FTS and compact hides inactive rows', async () => {
    const path = tempDbPath()
    const store = openStore(path)
    await store.createSession(session())
    await store.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'findmeplease oldunique' }],
      createdAt: 1,
    })
    await store.persistAssistant('s1', {
      id: 'a1',
      role: 'assistant',
      blocks: [{ type: 'thinking', text: 'pondering quietly' }],
      createdAt: 2,
    })
    await store.persistToolCalls('s1', {
      id: 'a2',
      role: 'assistant',
      blocks: [{ type: 'tool_use', id: 'c1', name: 'Read', input: { path: 'secretfile' } }],
      createdAt: 3,
    })
    await store.persistToolResults('s1', [
      {
        id: 't1',
        role: 'tool',
        toolUseId: 'c1',
        ok: true,
        blocks: [{ type: 'text', text: 'filecontents' }],
        createdAt: 4,
      },
    ])

    const db = new Database(path)
    try {
      expect(searchMessages(db, 'findmeplease').map((h) => h.messageId)).toEqual(['u1'])
      expect(searchMessages(db, 'pondering').map((h) => h.messageId)).toEqual(['a1'])
      expect(searchMessages(db, 'secretfile').map((h) => h.messageId)).toEqual(['a2'])
      expect(searchMessages(db, 'filecontents').map((h) => h.messageId)).toEqual(['t1'])
    } finally {
      db.close()
    }

    await store.recordCompact('s1', 1, 'sum', ['u1'])
    const after = new Database(path)
    try {
      expect(searchMessages(after, 'oldunique')).toEqual([])
      expect(searchMessages(after, 'pondering').map((h) => h.messageId)).toEqual(['a1'])
    } finally {
      after.close()
    }
  })

  test('persistToolResults keeps Read mtime across reload', async () => {
    const store = openStore()
    await store.createSession(session())
    await store.persistToolCalls('s1', {
      id: 'a_read',
      role: 'assistant',
      blocks: [{ type: 'tool_use', id: 'c_read', name: 'Read', input: { path: 'a.txt' } }],
      createdAt: 1,
    })
    await store.persistToolResults('s1', [
      {
        id: 't_read',
        role: 'tool',
        toolUseId: 'c_read',
        ok: true,
        blocks: [{ type: 'text', text: 'old\n' }],
        createdAt: 2,
        readMtimeMs: 1_700_000_000_000,
      },
    ])
    const loaded = await store.loadSession('s1')
    const row = loaded.messages.find(
      (m): m is Extract<Message, { role: 'tool' }> => m.role === 'tool',
    )
    expect(row?.readMtimeMs).toBe(1_700_000_000_000)
  })

  test('broken FTS does not throw from persist or compact', async () => {
    const path = tempDbPath()
    const store = openStore(path)
    await store.createSession(session())
    const db = new Database(path)
    db.exec('DROP TABLE messages_fts')
    db.close()

    await expect(
      store.persistUser('s1', {
        id: 'u1',
        role: 'user',
        blocks: [{ type: 'text', text: 'hi' }],
        createdAt: 1,
      }),
    ).resolves.toBeUndefined()
    await expect(
      store.persistAssistant('s1', {
        id: 'a1',
        role: 'assistant',
        blocks: [{ type: 'text', text: 'ok' }],
        createdAt: 2,
      }),
    ).resolves.toBeUndefined()
    await expect(
      store.persistToolCalls('s1', {
        id: 'a2',
        role: 'assistant',
        blocks: [{ type: 'tool_use', id: 'c1', name: 'Echo', input: {} }],
        createdAt: 3,
      }),
    ).resolves.toBeUndefined()
    await expect(
      store.persistToolResults('s1', [
        {
          id: 't1',
          role: 'tool',
          toolUseId: 'c1',
          ok: true,
          blocks: [{ type: 'text', text: 'done' }],
          createdAt: 4,
        },
      ]),
    ).resolves.toBeUndefined()
    await expect(store.recordCompact('s1', 1, 'sum', ['u1'])).resolves.toBeUndefined()

    const loaded = await store.loadSession('s1')
    expect(loaded.messages.map((m) => m.id).sort()).toEqual(['a1', 'a2', 't1'])
  })

  test('searchSessionStore finds sqlite hits, skips memory, and fail-opens', async () => {
    const path = tempDbPath()
    const store = openStore(path)
    await store.createSession(session({ id: 'sess123456' }))
    await store.persistUser('sess123456', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'searchableunique' }],
      createdAt: 1,
    })

    const hits = searchSessionStore(store, 'searchableunique')
    expect(hits.map((h) => h.messageId)).toEqual(['u1'])
    expect(hits[0]?.sessionId).toBe('sess123456')
    expect(searchSessionStore(store, 'searchableunique', { sessionId: 'other' })).toEqual([])
    expect(searchSessionStore(createMemoryStore(), 'searchableunique')).toEqual([])

    const db = new Database(path)
    db.exec('DROP TABLE messages_fts')
    db.close()
    expect(searchSessionStore(store, 'searchableunique')).toEqual([])
  })

  test('second store instance on the same file may read', async () => {
    const path = tempDbPath()
    const writer = openStore(path)
    await writer.createSession(session())
    await writer.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'hi' }],
      createdAt: 1,
    })
    const reader = openStore(path)
    const loaded = await reader.loadSession('s1')
    expect(loaded.messages.map((m) => m.id)).toEqual(['u1'])
  })

  test('concurrent drain delivers each notice once', async () => {
    const path = tempDbPath()
    const a = openStore(path)
    const b = openStore(path)
    await a.createSession(session())
    await a.enqueueAgentMail('s1', 'only-once')
    const [first, second] = await Promise.all([a.drainAgentMail('s1'), b.drainAgentMail('s1')])
    const combined = [...first, ...second]
    expect(combined).toEqual(['only-once'])
  })

  test('peekAgentMail does not consume rows', async () => {
    const store = openStore()
    await store.createSession(session())
    await store.enqueueAgentMail('s1', 'keep')
    expect(await store.peekAgentMail('s1')).toEqual(['keep'])
    expect(await store.peekAgentMail('s1')).toEqual(['keep'])
    expect(await store.drainAgentMail('s1')).toEqual(['keep'])
    expect(await store.peekAgentMail('s1')).toEqual([])
  })

  test('deleteSession removes the session, children, and messages', async () => {
    const store = openStore()
    await store.createSession(session())
    await store.createSession(session({ id: 'child', parentSessionId: 's1' }))
    await store.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'hi' }],
      createdAt: 1,
    })
    await store.upsertPendingAsk({
      callId: 'call_keep',
      sessionId: 's1',
      kind: 'leftover',
      tool: 'Bash',
      message: 'Bash?',
      input: {},
      createdAt: 1,
    })
    await store.deleteSession('s1')
    await expect(store.loadSession('s1')).rejects.toBeInstanceOf(PersistError)
    await expect(store.loadSession('child')).rejects.toBeInstanceOf(PersistError)
    expect(await store.listSessions()).toEqual([])
    expect(await store.listPendingAsks('s1')).toEqual([])
    expect(await store.getPendingAsk('call_keep')).toBeUndefined()
  })

  test('clearConversation wipes this session and keeps job, child, and rules', async () => {
    const store = openStore()
    const job = {
      baseBranch: 'main',
      shadowBranch: 'raven/s',
      baseCommitSha: 'abc123',
      worktreePath: '/tmp/wt',
      pendingResetSha: 'def456',
    }
    await store.createSession(
      session({
        permissionMode: 'acceptEdits',
        title: 'old title',
        followup: 'run tests',
        lastEnd: { reason: 'completed' },
        jobError: 'stale',
        todos: [{ text: 'ship', status: 'pending' }],
        usage: { input: 10, output: 4, cacheRead: 1, cacheWrite: 2 },
        job,
      }),
    )
    await store.createSession(session({ id: 'child', parentSessionId: 's1' }))
    await store.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'hi' }],
      createdAt: 1,
    })
    await store.persistUser('child', {
      id: 'cu1',
      role: 'user',
      blocks: [{ type: 'text', text: 'child' }],
      createdAt: 2,
    })
    await store.upsertPendingAsk({
      callId: 'call_parent',
      sessionId: 's1',
      kind: 'leftover',
      tool: 'Bash',
      message: 'Bash?',
      input: {},
      createdAt: 1,
    })
    await store.upsertPendingAsk({
      callId: 'call_child',
      sessionId: 'child',
      kind: 'leftover',
      tool: 'Bash',
      message: 'Child?',
      input: {},
      createdAt: 2,
    })
    await store.appendStreamEvent('s1', { type: 'text_delta', text: 'x' })
    await store.appendStreamEvent('child', { type: 'text_delta', text: 'y' })
    await store.enqueueAgentMail('s1', 'old-mail')
    await store.setPermissionRules('s1', [
      { id: 'r1', sessionId: 's1', tool: 'Bash', spec: {}, behavior: 'allow' },
    ])
    await store.acquireSessionLock('s1', { holderId: 'a', holderName: 'tui' })

    const next = session({
      permissionMode: 'acceptEdits',
      compactGeneration: 1,
      todos: [],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      job,
      updatedAt: 99,
    })
    await store.clearConversation({ session: next, inactivatedIds: ['u1'], generation: 1 })

    const loaded = await store.loadSession('s1')
    expect(loaded.session.id).toBe('s1')
    expect(loaded.messages).toEqual([])
    expect(loaded.session.job).toEqual(job)
    expect(loaded.session.permissionMode).toBe('acceptEdits')
    expect(loaded.session.todos).toEqual([])
    expect(loaded.session.title).toBeUndefined()
    expect(loaded.session.followup).toBeUndefined()
    expect(loaded.session.lastEnd).toBeUndefined()
    expect(loaded.session.jobError).toBeUndefined()
    expect(loaded.session.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
    expect(loaded.session.compactGeneration).toBe(1)
    expect(await store.listPendingAsks('s1')).toEqual([])
    expect(await store.lastStreamSeq('s1')).toBe(0)
    expect(await store.peekAgentMail('s1')).toEqual([])
    expect(await store.listPendingAsks('child')).toHaveLength(1)
    expect(await store.lastStreamSeq('child')).toBe(1)
    const child = await store.loadSession('child')
    expect(child.messages.map((msg) => msg.id)).toEqual(['cu1'])
    expect(await store.listPermissionRules('s1')).toHaveLength(1)
    const db = sqliteStoreDatabase(store)
    expect(db).toBeDefined()
    const boundary = db!
      .query(`SELECT generation, summary FROM compact_boundaries WHERE session_id = ?`)
      .get('s1') as { generation: number; summary: string }
    expect(boundary).toEqual({ generation: 1, summary: 'clear' })
    await expect(store.createSession(session())).rejects.toBeInstanceOf(PersistError)
    await expect(
      store.acquireSessionLock('s1', { holderId: 'b', holderName: 'serve' }),
    ).rejects.toMatchObject({ name: 'SessionLockError' })
    await store.releaseSessionLock('s1', 'a')
  })

  test('clearConversation with no ids skips the compact boundary', async () => {
    const store = openStore()
    await store.createSession(session({ compactGeneration: 4 }))
    await store.clearConversation({
      session: session({ compactGeneration: 4, todos: [], updatedAt: 2 }),
      inactivatedIds: [],
      generation: 4,
    })
    const loaded = await store.loadSession('s1')
    expect(loaded.session.compactGeneration).toBe(4)
    expect(loaded.messages).toEqual([])
    const db = sqliteStoreDatabase(store)
    expect(
      db!.query(`SELECT 1 AS ok FROM compact_boundaries WHERE session_id = ?`).get('s1'),
    ).toBeNull()
  })

  test('clearConversation throw leaves transcript, asks, and stream', async () => {
    const store = openStore()
    await store.createSession(
      session({
        lastEnd: { reason: 'completed' },
        todos: [{ text: 'keep', status: 'pending' }],
      }),
    )
    await store.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'keep' }],
      createdAt: 1,
    })
    await store.recordCompact('s1', 1, 'prior', ['u1'])
    await store.persistUser('s1', {
      id: 'u2',
      role: 'user',
      blocks: [{ type: 'text', text: 'later' }],
      createdAt: 2,
    })
    await store.upsertPendingAsk({
      callId: 'call_keep',
      sessionId: 's1',
      kind: 'leftover',
      tool: 'Bash',
      message: 'Bash?',
      input: {},
      createdAt: 3,
    })
    await store.appendStreamEvent('s1', { type: 'text_delta', text: 'x' })

    await expect(
      store.clearConversation({
        session: session({
          compactGeneration: 1,
          todos: [],
          updatedAt: 99,
        }),
        inactivatedIds: ['u2'],
        generation: 1,
      }),
    ).rejects.toBeInstanceOf(Error)

    const loaded = await store.loadSession('s1')
    expect(loaded.messages.map((msg) => msg.id)).toEqual(['u2'])
    expect(loaded.session.lastEnd).toEqual({ reason: 'completed' })
    expect(loaded.session.todos).toEqual([{ text: 'keep', status: 'pending' }])
    expect(await store.listPendingAsks('s1')).toHaveLength(1)
    expect(await store.lastStreamSeq('s1')).toBe(1)
  })

  test('recordCompactAndUpsertSession inactivates ids and dual-writes pending_reset_sha in one tx', async () => {
    const store = openStore()
    const job = {
      baseBranch: 'main',
      shadowBranch: 'raven/s',
      baseCommitSha: 'abc123',
      worktreePath: '/tmp/wt',
      pendingResetSha: 'def456',
    }
    await store.createSession(session({ job: { ...job, pendingResetSha: undefined } }))
    await store.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'drop' }],
      createdAt: 1,
    })
    await store.recordCompactAndUpsertSession({
      session: session({ job, compactGeneration: 1 }),
      inactivatedIds: ['u1'],
      generation: 1,
      summary: 'rewind',
    })
    const loaded = await store.loadSession('s1')
    expect(loaded.messages.map((msg) => msg.id)).toEqual([])
    expect(loaded.session.job?.pendingResetSha).toBe('def456')
    const db = sqliteStoreDatabase(store)!
    const row = db.query('SELECT pending_reset_sha, job_json FROM sessions WHERE id = ?').get('s1') as {
      pending_reset_sha: string | null
      job_json: string
    }
    expect(row.pending_reset_sha).toBe('def456')
    expect(JSON.parse(row.job_json).pendingResetSha).toBe('def456')
  })

  test('recordCompactAndUpsertSession throw rolls back inactivate and column', async () => {
    const store = openStore()
    await store.createSession(
      session({
        job: {
          baseBranch: 'main',
          shadowBranch: 'raven/s',
          baseCommitSha: 'abc123',
          worktreePath: '/tmp/wt',
        },
      }),
    )
    await store.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'keep' }],
      createdAt: 1,
    })
    const db = sqliteStoreDatabase(store)!
    db.exec(`
      CREATE TRIGGER fail_pending_reset
      BEFORE UPDATE OF pending_reset_sha ON sessions
      WHEN NEW.pending_reset_sha IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'boom');
      END
    `)
    await expect(
      store.recordCompactAndUpsertSession({
        session: session({
          job: {
            baseBranch: 'main',
            shadowBranch: 'raven/s',
            baseCommitSha: 'abc123',
            worktreePath: '/tmp/wt',
            pendingResetSha: 'def456',
          },
        }),
        inactivatedIds: ['u1'],
        generation: 1,
        summary: 'rewind',
      }),
    ).rejects.toBeInstanceOf(Error)
    const loaded = await store.loadSession('s1')
    expect(loaded.messages.map((msg) => msg.id)).toEqual(['u1'])
    expect(loaded.session.job?.pendingResetSha).toBeUndefined()
    const col = db.query('SELECT pending_reset_sha FROM sessions WHERE id = ?').get('s1') as {
      pending_reset_sha: string | null
    }
    expect(col.pending_reset_sha).toBeNull()
  })
})

registerBranchStoreTests(() => openStore())

describe('sqlite leaf guards', () => {
  test('a missing leaf throws and a cycle throws', async () => {
    const store = openStore()
    await store.createSession(session())
    await store.persistUser('s1', userRow('a', 1))
    await store.persistUser('s1', userRow('b', 2))
    const db = sqliteStoreDatabase(store)!
    db.query('UPDATE sessions SET leaf_id = ? WHERE id = ?').run('missing', 's1')
    await expect(store.loadMessages!('s1')).rejects.toThrow('leaf not found: missing')
    db.query('UPDATE sessions SET leaf_id = ? WHERE id = ?').run('a', 's1')
    db.query('UPDATE messages SET parent_id = ? WHERE id = ?').run('b', 'a')
    db.query('UPDATE messages SET parent_id = ? WHERE id = ?').run('a', 'b')
    await expect(store.loadMessages!('s1')).rejects.toThrow('message cycle')
  })

  test('an inactive leaf is walked without writing', async () => {
    const store = openStore()
    await store.createSession(session())
    await store.persistUser('s1', userRow('a', 1))
    await store.persistUser('s1', userRow('b', 2))
    const db = sqliteStoreDatabase(store)!
    db.query('UPDATE messages SET active = 0 WHERE id = ?').run('b')
    expect((await store.loadMessages!('s1')).map((msg) => msg.id)).toEqual(['a'])
    const leaf = db.query('SELECT leaf_id FROM sessions WHERE id = ?').get('s1') as {
      leaf_id: string | null
    }
    expect(leaf.leaf_id).toBe('b')
  })
})

function userRow(id: string, createdAt: number): Extract<Message, { role: 'user' }> {
  return { id, role: 'user', blocks: [{ type: 'text', text: id }], createdAt }
}
