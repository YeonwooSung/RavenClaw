import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSqliteStore,
  loadConfig,
  SessionLockError,
  setProjectTrust,
  type RoundEnd,
  type SessionStore,
} from '@ravenclaw/core'
import {
  createAskBridge,
  newSessionRecord,
  openEngine,
  providerFromConfig,
  resumeRuntime,
  type CliRuntime,
} from './engine'

type ClosableStore = SessionStore & { close(): void }

let home = ''
const stores: ClosableStore[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'raven-resume-runtime-'))
})

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  rmSync(home, { recursive: true, force: true })
})

function openStore(): ClosableStore {
  const store = createSqliteStore(join(home, 'state.db')) as ClosableStore
  stores.push(store)
  return store
}

async function addSession(store: SessionStore, id: string) {
  const session = newSessionRecord({ id, cwd: home, model: 'qwen', permissionMode: 'default' })
  await store.createSession(session)
  return session
}

async function addRunningTool(store: SessionStore, id: string) {
  await store.persistToolCalls(id, {
    id: `${id}-a1`,
    role: 'assistant',
    blocks: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }],
    createdAt: 1,
  })
}

/** An open session with an MCP connection that counts how often it is closed. */
async function openActive() {
  const store = openStore()
  const config = loadConfig({ home, flags: { provider: 'ollama', bare: true } })
  const provider = await providerFromConfig(config)
  provider.stream = async function* () {
    yield { type: 'text_delta', text: 'reply' }
    yield { type: 'stop', reason: 'end' }
  }
  const ask = createAskBridge()
  const mcp = { closed: 0 }
  const base = {
    config,
    provider,
    store,
    ask,
    cwd: home,
    lockHolderId: 'me',
    lockHolderName: 'tui' as const,
    mcpCloser: async () => {
      mcp.closed += 1
    },
  }
  const session = await addSession(store, 'active')
  const { engine } = await openEngine({ ...base, session, askUser: ask.ask, tools: [] })
  const runtime: CliRuntime = { ...base, engine }
  return { store, runtime, mcp }
}

async function submit(runtime: CliRuntime): Promise<RoundEnd> {
  const turn = runtime.engine.submitMessage('hi')
  while (true) {
    const next = await turn.next()
    if (next.done) return next.value
  }
}

const lockAs = (store: SessionStore, id: string, holderId: string) =>
  store.acquireSessionLock(id, { holderId, holderName: 'serve' })

describe('resumeRuntime', () => {
  test('a session locked elsewhere is refused without any write', async () => {
    const { store, runtime, mcp } = await openActive()
    await addSession(store, 'other')
    await addRunningTool(store, 'other')
    await lockAs(store, 'other', 'live')
    await expect(resumeRuntime(runtime, 'other')).rejects.toThrow(/session locked by serve until /)
    expect(await store.listActiveMessageIds('other')).toEqual(['other-a1'])
    expect(mcp.closed).toBe(0)
    expect((await submit(runtime)).reason).toBe('completed')
  })

  test('taking over a crashed session saves its repair once', async () => {
    const { store, runtime, mcp } = await openActive()
    await addSession(store, 'crashed')
    await addRunningTool(store, 'crashed')
    const resumed = await resumeRuntime(runtime, 'crashed')
    expect(await store.listActiveMessageIds('crashed')).toHaveLength(2)
    expect(mcp.closed).toBe(1)
    // The old session is free, the new one is not.
    await lockAs(store, 'active', 'someone')
    await expect(lockAs(store, 'crashed', 'someone')).rejects.toBeInstanceOf(SessionLockError)
    await resumed.engine.close()
  })

  test.each(['active', 'other'])('a failed resume of %s leaves the active session usable', async (id) => {
    const { store, runtime, mcp } = await openActive()
    if (id === 'other') await addSession(store, id)
    const broken = { ...runtime, config: { ...runtime.config, agent: 'no-such-agent' } }
    await expect(resumeRuntime(broken, id)).rejects.toThrow('unknown agent')
    expect(mcp.closed).toBe(0)
    await expect(lockAs(openStore(), 'active', 'thief')).rejects.toBeInstanceOf(SessionLockError)
    if (id === 'other') await lockAs(store, 'other', 'someone')
    expect((await submit(runtime)).reason).toBe('completed')
    await runtime.engine.close()
  })

  test('/resume of the open session applies a new trust decision, /new does not', async () => {
    mkdirSync(join(home, '.git'))
    mkdirSync(join(home, 'user'))
    const before = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = join(home, 'user')
    try {
      const { runtime } = await openActive()
      const withHome = { ...runtime, config: { ...runtime.config, home: join(home, 'user') } }
      const first = await resumeRuntime(withHome, 'active')
      expect(first.projectTrust?.trusted).toBe(false)
      setProjectTrust(first.projectTrust!.root, true, join(home, 'user'))
      expect((await first.engine.clearKeepId()).ok).toBe(true)
      expect(first.projectTrust?.trusted).toBe(false)
      const second = await resumeRuntime(first, 'active')
      expect(second.projectTrust?.trusted).toBe(true)
      await second.engine.close()
    } finally {
      if (before === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = before
    }
  })

  test('an unknown session is reported as not found', async () => {
    const { runtime, mcp } = await openActive()
    await expect(resumeRuntime(runtime, 'nope')).rejects.toThrow('session not found: nope')
    expect(mcp.closed).toBe(0)
  })

  test('a failing MCP shutdown does not lose the resumed session', async () => {
    const { store, runtime } = await openActive()
    await addSession(store, 'next')
    runtime.mcpCloser = async () => {
      throw new Error('mcp close failed')
    }
    const resumed = await resumeRuntime(runtime, 'next')
    expect(resumed.engine.session.id).toBe('next')
    await expect(lockAs(store, 'next', 'thief')).rejects.toBeInstanceOf(SessionLockError)
    await resumed.engine.close()
  })
})
