import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore, loadConfig, type Message, type Provider } from '@ravenclaw/core'
import {
  createAskBridge,
  newSessionRecord,
  openEngine,
  providerFromConfig,
  resumeRuntime,
  type CliRuntime,
} from './engine'
import {
  createServeRuntimeCaches,
  createSessionEventHub,
  handleServeRequest,
  singleFlight,
  type ServeRequestContext,
} from './serve'

let home = ''
const unhandled: unknown[] = []
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason)
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'raven-serve-runtime-'))
  unhandled.length = 0
  process.on('unhandledRejection', onUnhandled)
})

afterEach(() => {
  process.off('unhandledRejection', onUnhandled)
  rmSync(home, { recursive: true, force: true })
})

/** Unhandled rejections are reported after the microtask queue drains. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20))

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return
    await Bun.sleep(5)
  }
  throw new Error('timed out')
}

async function makeServe(stream?: Provider['stream']) {
  const config = loadConfig({ home, flags: { provider: 'ollama', bare: true } })
  const provider = await providerFromConfig(config)
  provider.stream = stream ?? (async function* () {
    yield { type: 'text_delta', text: 'reply' }
    yield { type: 'stop', reason: 'end' }
  })
  const store = createMemoryStore()
  const ask = createAskBridge()
  const base = { config, provider, store, ask, cwd: home, lockHolderId: 'serve-test', lockHolderName: 'serve' as const }
  const open = async (sessionId: string): Promise<CliRuntime> => {
    const session = newSessionRecord({
      id: sessionId,
      cwd: home,
      model: config.model,
      permissionMode: 'default',
    })
    await store.createSession(session)
    const { engine } = await openEngine({ ...base, session, askUser: ask.ask, tools: [] })
    return { ...base, engine }
  }
  const hub = createSessionEventHub(store)
  const caches = createServeRuntimeCaches(hub)
  const id = 'sess_serve'
  const live = await caches.runtimeForSessionId(id, () => open(id))
  const ctx: ServeRequestContext = {
    secret: 's3cret',
    store,
    turnFlights: new Map(),
    hub,
    runtimeForTurn: async () => live,
    // As in runServe: an unknown id rejects inside the cache's singleFlight.
    runtimeForSession: (sessionId) =>
      caches.runtimeForSessionId(sessionId, () => resumeRuntime(base, sessionId)),
    createSession: (sessionId) => caches.runtimeForSessionId(sessionId, () => open(sessionId)),
    liveRuntimes: () => caches.liveEngines(),
  }
  const call = (method: string, path: string, body?: unknown) =>
    handleServeRequest(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers: { authorization: 'Bearer s3cret' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      ctx,
    )
  const userTexts = async (sessionId: string) =>
    (await store.loadSession(sessionId)).messages
      .filter((m): m is Extract<Message, { role: 'user' }> => m.role === 'user')
      .map((m) => m.blocks.map((b) => ('text' in b ? b.text : '')).join(''))
  return { ctx, call, id, store, live, userTexts }
}

describe('serve with the real engine wrapper', () => {
  test('POST and DELETE followup set and clear the slot', async () => {
    const { call, id, live } = await makeServe()
    const posted = await call('POST', `/v1/session/${id}/followup`, { text: 'later' })
    expect(await posted.json()).toEqual({ ok: true, queued: 'later' })
    expect(live.engine.getFollowup()).toBe('later')
    const cleared = await call('DELETE', `/v1/session/${id}/followup`)
    expect(await cleared.json()).toEqual({ ok: true, queued: null })
    expect(live.engine.getFollowup()).toBeNull()
    await live.engine.close()
  })

  test('a queued follow-up runs after the submitted turn', async () => {
    const { call, id, live, userTexts, ctx } = await makeServe()
    await call('POST', `/v1/session/${id}/followup`, { text: 'then this' })
    expect((await call('POST', `/v1/session/${id}/submit`, { text: 'first' })).status).toBe(202)
    await ctx.turnFlights.get(id)
    expect(await userTexts(id)).toEqual(['first', 'then this'])
    expect(live.engine.getFollowup()).toBeNull()
    await live.engine.close()
  })

  test('cancel clears a queued follow-up without running it', async () => {
    let started = false
    const { call, id, live, userTexts, ctx } = await makeServe(async function* (_req, signal) {
      started = true
      yield { type: 'text_delta', text: 'working' }
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    await call('POST', `/v1/session/${id}/submit`, { text: 'first' })
    await until(() => started)
    await call('POST', `/v1/session/${id}/followup`, { text: 'never' })
    expect((await call('POST', `/v1/session/${id}/cancel`)).status).toBe(202)
    await ctx.turnFlights.get(id)
    expect(live.engine.getFollowup()).toBeNull()
    expect(await userTexts(id)).not.toContain('never')
    await live.engine.close()
  })
})

test('GET session does not write to the messages of a running session', async () => {
  const { call, store } = await makeServe()
  const id = 'elsewhere'
  await store.createSession(newSessionRecord({ id, cwd: home, model: 'm', permissionMode: 'default' }))
  await store.persistToolCalls(id, {
    id: 'a1',
    role: 'assistant',
    blocks: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }],
    createdAt: 1,
  })
  await store.acquireSessionLock(id, { holderId: 'live', holderName: 'tui' })
  expect((await call('GET', `/v1/session/${id}`)).status).toBe(200)
  expect((await call('POST', `/v1/session/${id}/submit`, { text: 'hi' })).status).toBe(409)
  expect(await store.listActiveMessageIds(id)).toEqual(['a1'])
})

describe('serve follow-up epilogue', () => {
  test('a refused clear between a turn and its follow-up does not drop it', async () => {
    const { call, id, live, store, userTexts, ctx } = await makeServe()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let parked = false
    const listPendingAsks = store.listPendingAsks.bind(store)
    store.listPendingAsks = async (sessionId) => {
      if (!parked && live.engine.liveTurnId() === null && live.engine.session.lastEnd !== undefined) {
        parked = true
        await gate
      }
      return listPendingAsks(sessionId)
    }
    store.clearConversation = async () => {
      // The epilogue goes on while the clear is still undecided.
      release()
      await settle()
      throw new Error('database is locked')
    }
    await call('POST', `/v1/session/${id}/followup`, { text: 'keep me' })
    await call('POST', `/v1/session/${id}/submit`, { text: 'first' })
    await until(() => parked)
    const cleared = await call('POST', `/v1/session/${id}/clear`)
    expect(await cleared.json()).toEqual({ ok: false, notice: 'clear persist failed' })
    await ctx.turnFlights.get(id)
    expect(await userTexts(id)).toEqual(['first', 'keep me'])
    await live.engine.close()
  })

  test.each(['cancel', 'clear'])('/%s between a turn and its follow-up stops it', async (action) => {
    const { call, id, live, store, userTexts, ctx } = await makeServe()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let parked = false
    const listPendingAsks = store.listPendingAsks.bind(store)
    store.listPendingAsks = async (sessionId) => {
      const idle = live.engine.liveTurnId() === null
      if (!parked && idle && live.engine.session.lastEnd !== undefined) {
        parked = true
        await gate
      }
      return listPendingAsks(sessionId)
    }
    await call('POST', `/v1/session/${id}/followup`, { text: 'never' })
    await call('POST', `/v1/session/${id}/submit`, { text: 'first' })
    await until(() => parked)
    await call('POST', `/v1/session/${id}/${action}`)
    release()
    await ctx.turnFlights.get(id)
    expect(await userTexts(id)).not.toContain('never')
    expect(live.engine.getFollowup()).toBeNull()
    await live.engine.close()
  })

  test('a store error while republishing parked asks is not unhandled', async () => {
    const { call, id, live, store } = await makeServe()
    store.listPendingAsks = async () => {
      throw new Error('database is locked')
    }
    const res = await call('GET', `/v1/session/${id}/stream`)
    expect(res.status).toBe(200)
    await settle()
    expect(unhandled).toEqual([])
    await res.body?.cancel()
    await live.engine.close()
  })
})

describe('serve flight cleanup', () => {
  test('a failed flight rejects only its caller', async () => {
    const flights = new Map<string, Promise<unknown>>()
    const failure = new Error('boom')
    await expect(singleFlight(flights, 'k', () => Promise.reject(failure))).rejects.toBe(failure)
    await settle()
    expect(unhandled).toEqual([])
    expect(flights.size).toBe(0)
  })

  test('streaming an unknown session does not leave an unhandled rejection', async () => {
    const { call, live } = await makeServe()
    expect((await call('GET', '/v1/session/nope/stream')).status).toBe(404)
    await settle()
    expect(unhandled).toEqual([])
    await live.engine.close()
  })

  test('submitting to a new session id does not leave an unhandled rejection', async () => {
    const { call, live, ctx, userTexts } = await makeServe()
    expect((await call('POST', '/v1/session/fresh/submit', { text: 'hello' })).status).toBe(202)
    await ctx.turnFlights.get('fresh')
    await settle()
    expect(unhandled).toEqual([])
    expect(await userTexts('fresh')).toEqual(['hello'])
    await (await ctx.runtimeForSession('fresh'))?.engine.close?.()
    await live.engine.close()
  })
})
