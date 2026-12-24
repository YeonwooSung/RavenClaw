import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { INCOMPLETE_TEXT, makeToolMessage } from '../loop/pairing'
import { SessionLockError, type Message, type SessionRecord, type SessionStore } from '../types'
import { createFileHistory } from './file-history'
import { createMemoryStore } from './memory-store'
import { resumeSession } from './resume'
import { rewindLastTurn } from './rewind'
import { createSqliteStore, searchSessionStore, sqliteStoreDatabase } from './sqlite-store'

const TEST_DIR = mkdtempSync(join(tmpdir(), 'raven-test-cwd-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

type ClosableStore = SessionStore & { close(): void }

const tempDirs: string[] = []
const stores: ClosableStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ravenclaw-ownership-'))
  tempDirs.push(dir)
  return dir
}

function openSqlite(path = join(tempDir(), 'state.db')): ClosableStore {
  const store = createSqliteStore(path) as ClosableStore
  stores.push(store)
  return store
}

function session(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 's1',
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

function user(id: string, text = id): Extract<Message, { role: 'user' }> {
  return { id, role: 'user', blocks: [{ type: 'text', text }], createdAt: 1 }
}

function reply(id: string): Extract<Message, { role: 'assistant' }> {
  return { id, role: 'assistant', blocks: [{ type: 'text', text: id }], createdAt: 1 }
}

function calls(id: string, ...callIds: string[]): Extract<Message, { role: 'assistant' }> {
  return {
    id,
    role: 'assistant',
    blocks: callIds.map((callId) => ({ type: 'tool_use', id: callId, name: 'Bash', input: {} })),
    createdAt: 1,
  }
}

async function startTurn(store: SessionStore, ...callIds: string[]): Promise<void> {
  await store.createSession(session())
  await store.persistUser('s1', user('u1'))
  await store.persistToolCalls('s1', calls('a1', ...callIds))
}

const own = (store: SessionStore, holderId = 'owner') =>
  store.acquireSessionLock('s1', { holderId, holderName: 'tui' })

const ids = (messages: Message[]) => messages.map((msg) => msg.id)

const results = (messages: Message[]) =>
  messages.flatMap((msg) => (msg.role === 'tool' ? [[msg.toolUseId, textOf(msg)]] : []))

function textOf(msg: Message): string {
  return msg.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
}

describe('two stores on one database', () => {
  test('an observer load does not hide the result of a running tool', async () => {
    const path = join(tempDir(), 'state.db')
    const live = openSqlite(path)
    const observer = openSqlite(path)
    await startTurn(live, 'c1')
    await own(live)

    const seen = await observer.loadSession('s1')
    expect(results(seen.messages)).toEqual([['c1', INCOMPLETE_TEXT]])
    expect(await live.listActiveMessageIds('s1')).toEqual(['u1', 'a1'])

    await live.persistToolResults('s1', [makeToolMessage('c1', true, 'REAL')])
    for (const store of [live, observer]) {
      expect(results((await store.loadSession('s1')).messages)).toEqual([['c1', 'REAL']])
    }
  })

  test('two resumes at once repair once', async () => {
    const path = join(tempDir(), 'state.db')
    const a = openSqlite(path)
    const b = openSqlite(path)
    await startTurn(a, 'c1')
    const resume = async (store: SessionStore, holderId: string) => {
      await own(store, holderId)
      return resumeSession(store, 's1', { lockHolderId: holderId })
    }
    const settled = await Promise.allSettled([resume(a, 'a'), resume(b, 'b')])
    expect(settled.map((row) => row.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(await a.listActiveMessageIds('s1')).toHaveLength(3)
  })

  test('the owner repairs from what the store holds after the lock', async () => {
    const path = join(tempDir(), 'state.db')
    const before = openSqlite(path)
    const next = openSqlite(path)
    await startTurn(before, 'c1')
    await next.loadSession('s1')
    await before.persistToolResults('s1', [makeToolMessage('c1', true, 'REAL')])
    await own(next)
    const loaded = await next.loadSession('s1', { lockHolderId: 'owner' })
    expect(results(loaded.messages)).toEqual([['c1', 'REAL']])
    expect(await next.listActiveMessageIds('s1')).toHaveLength(3)
  })
})

for (const [name, open] of [
  ['memory', createMemoryStore],
  ['sqlite', () => openSqlite()],
] as Array<[string, () => SessionStore]>) {
  describe(`${name} store`, () => {
    test('loadSession repairs in memory and writes nothing', async () => {
      const store = open()
      await startTurn(store, 'c1', 'c2')
      const loaded = await store.loadSession('s1')
      expect(results(loaded.messages)).toEqual([
        ['c1', INCOMPLETE_TEXT],
        ['c2', INCOMPLETE_TEXT],
      ])
      expect(ids(await store.loadMessages!('s1'))).toEqual(['u1', 'a1'])
    })

    test('the lock holder persists the repair once', async () => {
      const store = open()
      await startTurn(store, 'c1')
      await own(store)
      const first = await store.loadSession('s1', { lockHolderId: 'owner' })
      expect(results(first.messages)).toEqual([['c1', INCOMPLETE_TEXT]])
      const again = await store.loadSession('s1', { lockHolderId: 'owner' })
      expect(ids(again.messages)).toEqual(ids(first.messages))
      expect(ids(await store.loadMessages!('s1'))).toEqual(ids(first.messages))
    })

    test('a caller without the lock cannot persist a repair', async () => {
      const store = open()
      await startTurn(store, 'c1')
      const load = () => store.loadSession('s1', { lockHolderId: 'other' })
      await expect(load()).rejects.toBeInstanceOf(SessionLockError)
      await own(store)
      await expect(load()).rejects.toThrow(/session locked by tui until /)
      expect(await store.listActiveMessageIds('s1')).toHaveLength(2)
    })

    test('the owner leaves a call that waits for an answer unpaired', async () => {
      const store = open()
      await startTurn(store, 'c1', 'c2')
      await store.upsertPendingAsk({
        callId: 'c1',
        sessionId: 's1',
        kind: 'leftover',
        tool: 'Bash',
        message: 'Bash?',
        input: {},
        createdAt: 1,
      })
      await own(store)
      const loaded = await store.loadSession('s1', { lockHolderId: 'owner' })
      expect(results(loaded.messages)).toEqual([['c2', INCOMPLETE_TEXT]])
      await store.persistToolResults('s1', [makeToolMessage('c1', true, 'answered')])
      expect(results((await store.loadSession('s1')).messages)).toEqual([
        ['c2', INCOMPLETE_TEXT],
        ['c1', 'answered'],
      ])
    })

    test('the owner load keeps the pending reset and the compacted path', async () => {
      const store = open()
      const job = {
        baseBranch: 'main',
        shadowBranch: 'raven/s1',
        baseCommitSha: 'abc',
        worktreePath: '/tmp/none',
        pendingResetSha: 'abc',
      }
      await store.createSession(session({ job }))
      await store.persistUser('s1', user('u0'))
      await store.persistAssistant('s1', reply('a0'))
      await store.persistUser('s1', user('u1'))
      await store.persistToolCalls('s1', calls('a1', 'c1'))
      await store.spliceCompactPath('s1', {
        generation: 1,
        summaryText: 'sum',
        inserted: [user('sum')],
        boundaryId: 'a1',
      })
      await own(store)
      const loaded = await store.loadSession('s1', { lockHolderId: 'owner' })
      expect(loaded.session.job?.pendingResetSha).toBe('abc')
      expect(loaded.session.compactGeneration).toBe(1)
      expect(ids(loaded.messages).slice(0, 2)).toEqual(['sum', 'a1'])
      expect(ids(await store.loadMessages!('s1'))).toEqual(ids(loaded.messages))
    })

    test('a gap inside the history is not repaired at the end of it', async () => {
      const store = open()
      await startTurn(store, 'c1')
      await store.persistUser('s1', user('u2'))
      await store.persistAssistant('s1', reply('a2'))
      await own(store)
      const loaded = await store.loadSession('s1', { lockHolderId: 'owner' })
      expect(results(loaded.messages)).toEqual([['c1', INCOMPLETE_TEXT]])
      expect(ids(await store.loadMessages!('s1'))).toEqual(['u1', 'a1', 'u2', 'a2'])
    })

    test('real results replace incomplete rows in place', async () => {
      const store = open()
      await startTurn(store, 'c1', 'c2')
      await own(store)
      await store.loadSession('s1', { lockHolderId: 'owner' })
      const real = [makeToolMessage('c1', true, 'ONE'), makeToolMessage('c2', true, 'TWO')]
      await store.persistToolResults('s1', real)
      // A retry of the same write changes nothing.
      await store.persistToolResults('s1', real)
      expect(ids(await store.loadMessages!('s1'))).toEqual(['u1', 'a1', ...ids(real)])
      expect(await store.listActiveMessageIds('s1')).toHaveLength(4)
      const loaded = await store.loadSession('s1')
      expect(results(loaded.messages)).toEqual([['c1', 'ONE'], ['c2', 'TWO']])
    })

    test('a real result that arrives after more turns still wins, and rewind keeps the history', async () => {
      const store = open()
      await startTurn(store, 'c1')
      await own(store)
      await store.loadSession('s1', { lockHolderId: 'owner' })
      await store.persistUser('s1', user('u2'))
      await store.persistAssistant('s1', reply('a2'))
      const real = makeToolMessage('c1', true, 'REAL')
      await store.persistToolResults('s1', [real])
      const loaded = await store.loadSession('s1')
      expect(ids(loaded.messages)).toEqual(['u1', 'a1', real.id, 'u2', 'a2'])

      const rewound = await rewindLastTurn({
        fileHistory: createFileHistory('s1', tempDir()),
        messages: loaded.messages,
        store,
        sessionId: 's1',
        session: loaded.session,
      })
      expect(rewound.ok).toBe(true)
      expect(ids((await store.loadSession('s1')).messages)).toEqual(['u1', 'a1', real.id])
    })

    test('a result pairs with the latest call that uses its id', async () => {
      const store = open()
      await startTurn(store, 'c1')
      await own(store)
      await store.loadSession('s1', { lockHolderId: 'owner' })
      await store.persistToolCalls('s1', calls('a2', 'c1'))
      await store.persistToolResults('s1', [makeToolMessage('c1', true, 'SECOND')])
      expect(results((await store.loadSession('s1')).messages)).toEqual([
        ['c1', INCOMPLETE_TEXT],
        ['c1', 'SECOND'],
      ])
    })

    test('deleteSession refuses a locked session and names the holder', async () => {
      const store = open()
      await startTurn(store, 'c1')
      await own(store)
      await expect(store.deleteSession('s1')).rejects.toThrow(/session locked by tui until /)
      expect(await store.listActiveMessageIds('s1')).toHaveLength(2)
      await store.releaseSessionLock('s1', 'owner')
      await store.deleteSession('s1')
      expect(await store.listSessions()).toEqual([])
    })

    test('deleteSession ignores an expired lock', async () => {
      const store = open()
      await startTurn(store, 'c1')
      await store.acquireSessionLock('s1', { holderId: 'gone', holderName: 'tui', ttlMs: 1 })
      await Bun.sleep(5)
      await store.deleteSession('s1')
      expect(await store.listSessions()).toEqual([])
    })

    test('a lock anywhere above or below protects the session tree', async () => {
      const store = open()
      await store.createSession(session())
      await store.createSession(session({ id: 'child', parentSessionId: 's1' }))
      await store.createSession(session({ id: 'grandchild', parentSessionId: 'child' }))
      const lock = { holderId: 'x', holderName: 'serve' }
      await store.acquireSessionLock('s1', lock)
      await expect(store.deleteSession('grandchild')).rejects.toBeInstanceOf(SessionLockError)
      await store.releaseSessionLock('s1', 'x')
      await store.acquireSessionLock('grandchild', lock)
      await expect(store.deleteSession('s1')).rejects.toBeInstanceOf(SessionLockError)
      expect(await store.listSessions()).toHaveLength(3)
      await store.releaseSessionLock('grandchild', 'x')
      await store.deleteSession('s1')
      expect(await store.listSessions()).toEqual([])
    })
  })
}

test('a replaced incomplete row leaves the search index', async () => {
  const store = openSqlite()
  await startTurn(store, 'c1')
  await own(store)
  await store.loadSession('s1', { lockHolderId: 'owner' })
  await store.persistToolResults('s1', [makeToolMessage('c1', true, 'pineapple')])
  expect(searchSessionStore(store, 'incomplete')).toEqual([])
  expect(searchSessionStore(store, 'pineapple')).toHaveLength(1)
})

test('a failed delete removes nothing', async () => {
  const store = openSqlite()
  await startTurn(store, 'c1')
  await store.createSession(session({ id: 'child', parentSessionId: 's1' }))
  await store.persistUser('child', user('cu1'))
  sqliteStoreDatabase(store)!.exec(
    `CREATE TRIGGER keep BEFORE DELETE ON sessions WHEN OLD.id = 's1'
     BEGIN SELECT RAISE(ABORT, 'kept'); END`,
  )
  await expect(store.deleteSession('s1')).rejects.toThrow('kept')
  expect(await store.listActiveMessageIds('s1')).toHaveLength(2)
  expect(await store.listActiveMessageIds('child')).toHaveLength(1)
})

test('locking an unknown session says it was not found', async () => {
  await expect(own(openSqlite())).rejects.toThrow('session not found: s1')
})
