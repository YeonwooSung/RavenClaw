import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createFileHistory,
  createTaskRegistry,
  loadConfig,
  type Message,
  type PermissionRule,
  type RoundEnd,
  type SessionBranchNode,
  type SessionEngine,
  type SessionListFilter,
  type SessionRecord,
  type SessionStore,
  type StreamEvent,
  type UserSubmitInput,
} from '@ravenclaw/core'
import { createAskBridge, type AskBridge, type CliRuntime } from './engine'
import { runOpenTuiApp } from './opentui-app'

const TEST_DIR = mkdtempSync(join(tmpdir(), 'raven-test-cwd-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

function makeSession(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 'sess_opentui',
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

function asyncLines(...lines: string[]): AsyncIterable<string> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const line of lines) yield line
    },
  }
}

function fakeRuntime(
  engine: SessionEngine,
  extras: {
    ask?: AskBridge
    store?: SessionStore
    cwd?: string
    funding?: 'byok' | 'included'
    hasPaidCapacityPlan?: boolean
  } = {},
): CliRuntime {
  if (extras.funding !== undefined) engine.session.funding = extras.funding
  return {
    engine,
    ask: extras.ask ?? createAskBridge(),
    store: extras.store ?? fakeStore(),
    cwd: extras.cwd ?? '/proj',
    config: {
      ads: { feedUrl: '' },
      profile: { id: 'dummy' },
      home: join(TEST_DIR, 'home'),
      model: 'dummy',
      mcp: { servers: [] },
    },
    hasPaidCapacityPlan: extras.hasPaidCapacityPlan,
    lockHolderId: 'holder-opentui',
    lockHolderName: 'tui',
  } as CliRuntime
}

function fakeStore(
  sessions: SessionRecord[] = [],
  extras: {
    messages?: Record<string, Message[]>
    rules?: Record<string, PermissionRule[]>
    branchNodes?: Record<string, SessionBranchNode[]>
  } = {},
): SessionStore & {
  filters: SessionListFilter[]
  upserts: SessionRecord[]
} {
  const filters: SessionListFilter[] = []
  const upserts: SessionRecord[] = []
  return {
    filters,
    upserts,
    async listSessions(filter?: SessionListFilter) {
      if (filter) filters.push(filter)
      let rows = [...sessions]
      if (filter?.cwd !== undefined) {
        rows = rows.filter((row) => row.cwd === filter.cwd)
      }
      if (filter?.limit !== undefined) rows = rows.slice(0, filter.limit)
      return rows
    },
    async upsertSession(session: SessionRecord) {
      upserts.push({ ...session })
    },
    async loadSession(sessionId: string) {
      const session = sessions.find((row) => row.id === sessionId) ?? makeSession({ id: sessionId })
      return { session, messages: extras.messages?.[sessionId] ?? [] }
    },
    async loadMessages(sessionId: string) {
      return extras.messages?.[sessionId] ?? []
    },
    async listBranchNodes(sessionId: string) {
      return extras.branchNodes?.[sessionId] ?? []
    },
    async listPermissionRules(sessionId: string) {
      return extras.rules?.[sessionId] ?? []
    },
    async enqueueAgentMail() {},
    async peekAgentMail() {
      return []
    },
    async drainAgentMail() {
      return []
    },
    async acquireSessionLock() {},
    async renewSessionLock() {},
    async releaseSessionLock() {},
  } as SessionStore & { filters: SessionListFilter[]; upserts: SessionRecord[] }
}

function fakeEngine(
  session: SessionRecord,
  submit: (text: string) => AsyncGenerator<StreamEvent, RoundEnd>,
): SessionEngine {
  return {
    get session() {
      return session
    },
    tasks: createTaskRegistry(),
    fileHistory: createFileHistory(session.id),
    enqueueSteer() {},
    drainSteering() {
      return []
    },
    bindDrainQueued() {},
    async rewindLast() {
      return { ok: false, notice: 'nothing to rewind' }
    },
    async branchAt() {
      return { ok: false, notice: 'branch unavailable' }
    },
    async maybeFinishRewindReset() {
      return { ran: false, ok: true }
    },
    async clearKeepId() {
      return { ok: true as const, notice: 'session cleared' }
    },
    async whenTreeStop() {
      return { descendantWork: false, thisSessionWork: false }
    },
    submitMessage(input: UserSubmitInput) {
      const text = typeof input === 'string' ? input : (input.text ?? '')
      return submit(text)
    },
    async *replayPendingAsks() {},
    async applyAskAnswer() {
      return 'unmatched'
    },
    async compactNow() {},
    async setModel(profile) {
      session.model = profile.id
    },
    async setPermissionMode() {},
    reloadSystem() {},
    abort() {},
    liveTurnId() {
      return null
    },
    async close() {},
  }
}

describe('runOpenTuiApp', () => {
  test('renders a queued follow-up turn after the typed turn', async () => {
    const session = makeSession({ followup: 'slot text' })
    const engine = fakeEngine(session, async function* (text) {
      yield { type: 'text_delta', text: `reply to ${text}` }
      session.lastEnd = { reason: 'completed' }
      return { reason: 'completed' }
    })
    engine.getFollowup = () => session.followup ?? null
    engine.clearFollowup = async () => {
      delete session.followup
    }
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine), {
      input: asyncLines('first', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    const out = written.join('')
    expect(out).toContain('you  slot text')
    expect(out).toContain('reply to slot text')
  })

  test.each([
    ['another', 'resumed'],
    ['the same', 'resumed'],
    ['another', 'still resuming'],
  ])('a follow-up is left alone when %s session has %s during the turn', async (which, state) => {
    const session = makeSession()
    const submitted: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const engine = fakeEngine(session, async function* (text) {
      submitted.push(text)
      if (text === '[mailbox]') {
        session.followup = 'slot text'
        await gate
      }
      // The host only checks the mailbox after a turn that does not advance `/loop`.
      const reason = text === 'first' ? ('max_rounds' as const) : ('completed' as const)
      session.lastEnd = { reason }
      return { reason }
    })
    engine.getFollowup = () => session.followup ?? null
    engine.clearFollowup = async () => {
      delete session.followup
    }
    const next = fakeEngine(makeSession(which === 'the same' ? {} : { id: 'sess_other' }), emptyTurn)
    const store = fakeStore()
    let mail = ['wake']
    store.peekAgentMail = async () => mail.splice(0)
    const written: string[] = []
    const settle = () => Bun.sleep(20)
    await runOpenTuiApp(fakeRuntime(engine, { store }), {
      input: {
        async *[Symbol.asyncIterator]() {
          yield 'first'
          await settle()
          yield `/resume ${next.session.id}`
          await settle()
          yield '/quit'
        },
      },
      write: (chunk) => {
        written.push(chunk)
        if (state === 'resumed' && chunk.startsWith('resumed ')) release()
      },
      resumeRuntime: async () => {
        if (state === 'still resuming') {
          release()
          await settle()
        }
        return fakeRuntime(next, { store })
      },
    })
    await settle()
    expect(submitted).toEqual(['first', '[mailbox]'])
    expect(session.followup).toBe('slot text')
  })

  test.each([false, true])('/clear between a turn and its follow-up, done: %s', async (ok) => {
    const session = makeSession()
    const submitted: string[] = []
    const engine = fakeEngine(session, async function* (text) {
      submitted.push(text)
      if (text === '[mailbox]') session.followup = 'slot text'
      const reason = text === 'first' ? ('max_rounds' as const) : ('completed' as const)
      session.lastEnd = { reason }
      return { reason }
    })
    engine.getFollowup = () => session.followup ?? null
    engine.clearFollowup = async () => {
      delete session.followup
    }
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    engine.whenTreeStop = async () => {
      if (submitted.includes('[mailbox]')) await gate
      return { descendantWork: false, thisSessionWork: false }
    }
    engine.clearKeepId = async () => {
      release()
      await Bun.sleep(20)
      if (!ok) return { ok, notice: 'pending permission ask' }
      delete session.followup
      return { ok, notice: 'session cleared' }
    }
    const store = fakeStore()
    const mail = ['wake']
    store.peekAgentMail = async () => mail.splice(0)
    await runOpenTuiApp(fakeRuntime(engine, { store }), {
      input: {
        async *[Symbol.asyncIterator]() {
          yield 'first'
          await Bun.sleep(20)
          yield '/clear'
          await Bun.sleep(20)
          yield '/quit'
        },
      },
      write: () => undefined,
    })
    expect(submitted).toEqual(['first', '[mailbox]', ...(ok ? [] : ['slot text'])])
  })

  test('included funding writes house dock lines', async () => {
    const written: string[] = []
    const code = await runOpenTuiApp(
      fakeRuntime(fakeEngine(makeSession({ funding: 'included' }), emptyTurn), {
        funding: 'included',
        hasPaidCapacityPlan: true,
      }),
      {
        input: asyncLines('/quit'),
        write: (chunk) => {
          written.push(chunk)
        },
      },
    )
    expect(code).toBe(0)
    expect(written.join('')).toContain('RavenClaw stays local')
    expect(written.join('')).not.toContain('Need a higher session cap?')
  })

  test('user prompt streams text_delta into written lines and /quit exits 0', async () => {
    const submitted: string[] = []
    const engine = fakeEngine(makeSession(), async function* (text) {
      submitted.push(text)
      yield { type: 'text_delta', text: 'hello back' }
      return { reason: 'completed' }
    })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine), {
      input: asyncLines('hi', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(submitted).toEqual(['hi'])
    expect(written.join('')).toContain('hello back')
  })

  test('/theme lists the choices and applies the saved palette to fenced code', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-opentui-theme-'))
    const engine = fakeEngine(makeSession(), async function* (text) {
      yield { type: 'text_delta', text: '```ts\n' }
      yield { type: 'text_delta', text: `const ${text} = 1\n\`\`\`` }
      return { reason: 'completed' }
    })
    const runtime = fakeRuntime(engine)
    runtime.config.home = home
    const written: string[] = []
    try {
      const code = await runOpenTuiApp(runtime, {
        color: true,
        input: asyncLines('/theme', '/theme light', 'colored', '/theme off', 'plain', '/quit'),
        write: (chunk) => written.push(chunk),
      })
      expect(code).toBe(0)
      expect(written.join('')).toContain('Use /theme dark|light|off')
      expect(written.join('')).toContain('\x1b[35mconst\x1b[39m colored')
      expect(written.join('')).toContain('const plain = 1')
      expect(written.join('')).not.toContain('\x1b[35mconst\x1b[39m plain')
      expect(loadConfig({ home, flags: { provider: 'ollama' } }).syntaxTheme).toBe('off')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('permission_ask then y allows via the ask bridge', async () => {
    const answers: Array<'allow' | 'deny' | 'allow_always'> = []
    const ask = createAskBridge()
    const event: Extract<StreamEvent, { type: 'permission_ask' }> = {
      type: 'permission_ask',
      id: 'p1',
      tool: 'Bash',
      input: { command: 'ls' },
      message: 'Allow Bash?',
    }
    const engine = fakeEngine(makeSession(), async function* (text) {
      expect(text).toBe('run ls')
      yield event
      const answer = await ask.ask(event, new AbortController().signal)
      answers.push(answer)
      yield { type: 'text_delta', text: `answer:${answer}` }
      return { reason: 'completed' }
    })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { ask }), {
      input: asyncLines('run ls', 'y', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(answers).toEqual(['allow'])
    expect(written.join('')).toContain('Allow Bash?')
    expect(written.join('')).toContain('answer:allow')
  })

  test.each(['i', '/mode dontAsk'])('permission_ask then %s dismisses via the ask bridge', async (response) => {
    const answers: Array<'allow' | 'deny' | 'allow_always' | 'ignored'> = []
    const ask = createAskBridge()
    const event: Extract<StreamEvent, { type: 'permission_ask' }> = {
      type: 'permission_ask',
      id: 'p1',
      tool: 'Bash',
      input: { command: 'ls' },
      message: 'Allow Bash?',
    }
    const session = makeSession()
    const engine = fakeEngine(session, async function* (text) {
      expect(text).toBe('run ls')
      yield event
      const answer = await ask.ask(event, new AbortController().signal)
      answers.push(answer)
      yield { type: 'text_delta', text: `answer:${answer}` }
      return { reason: 'completed' }
    })
    engine.setPermissionMode = async (mode) => { session.permissionMode = mode }
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { ask }), {
      input: asyncLines('run ls', response, '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(answers).toEqual(['ignored'])
    expect(written.join('')).toContain('answer:ignored')
    expect(session.permissionMode).toBe(response === 'i' ? 'default' : 'dontAsk')
  })

  test('permission_ask skip and ignored aliases map to ignored', async () => {
    for (const line of ['skip', 'ignored', 'SKIP'] as const) {
      const answers: Array<'allow' | 'deny' | 'allow_always' | 'ignored'> = []
      const ask = createAskBridge()
      const event: Extract<StreamEvent, { type: 'permission_ask' }> = {
        type: 'permission_ask',
        id: 'p1',
        tool: 'Bash',
        input: { command: 'ls' },
        message: 'Allow Bash?',
      }
      const engine = fakeEngine(makeSession(), async function* (text) {
        expect(text).toBe('run ls')
        yield event
        answers.push(await ask.ask(event, new AbortController().signal))
        return { reason: 'completed' }
      })
      const code = await runOpenTuiApp(fakeRuntime(engine, { ask }), {
        input: asyncLines('run ls', line, '/quit'),
        write: () => {},
      })
      expect(code).toBe(0)
      expect(answers).toEqual(['ignored'])
    }
  })

  test('casual line during leftover-ask does not deny; y still allows', async () => {
    const answers: Array<'allow' | 'deny' | 'allow_always'> = []
    const ask = createAskBridge()
    const event: Extract<StreamEvent, { type: 'permission_ask' }> = {
      type: 'permission_ask',
      id: 'p1',
      tool: 'Bash',
      input: { command: 'ls' },
      message: 'Allow Bash?',
    }
    const engine = fakeEngine(makeSession(), async function* (text) {
      expect(text).toBe('run ls')
      yield event
      const answer = await ask.ask(event, new AbortController().signal)
      answers.push(answer)
      yield { type: 'text_delta', text: `answer:${answer}` }
      return { reason: 'completed' }
    })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { ask }), {
      input: asyncLines('run ls', 'hello there', 'y', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(answers).toEqual(['allow'])
    expect(written.join('')).toContain('answer:allow')
  })

  test('/resume with no sessions prints no sessions to resume', async () => {
    const store = fakeStore([])
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(fakeEngine(makeSession(), emptyTurn), { store }), {
      input: asyncLines('/resume', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(store.filters).toEqual([{ cwd: '/proj', limit: 20 }])
    expect(written.join('')).toContain('no sessions to resume')
    expect(written.join('')).not.toContain('unknown command')
  })

  test('/resume lists id[:8], title-or-model, and updatedAt', async () => {
    const store = fakeStore([
      makeSession({
        id: 'session-alpha-xxxx',
        title: 'Fix login',
        model: 'ignored-model',
        updatedAt: 1_700_000_000_000,
        cwd: '/proj',
      }),
      makeSession({
        id: 'otherid123456',
        model: 'claude-sonnet',
        updatedAt: 1_700_000_001_000,
        cwd: '/proj',
      }),
    ])
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(fakeEngine(makeSession(), emptyTurn), { store }), {
      input: asyncLines('/resume', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(store.filters).toEqual([{ cwd: '/proj', limit: 20 }])
    const out = written.join('')
    expect(out).toContain('session-  Fix login  2023-11-14T22:13:20.000Z')
    expect(out).toContain('otherid1  claude-sonnet  2023-11-14T22:13:21.000Z')
    expect(out).not.toContain('unknown command')
  })

  test('/resume <id> resumes and later turns use the new engine', async () => {
    const submitted: string[] = []
    const original = fakeEngine(makeSession(), async function* (text) {
      submitted.push(`original:${text}`)
      return { reason: 'completed' }
    })
    const resumed = fakeEngine(
      makeSession({ id: 'abcdef12-9999-0000' }),
      async function* (text) {
        submitted.push(`resumed:${text}`)
        yield { type: 'text_delta', text: 'from resumed' }
        return { reason: 'completed' }
      },
    )
    const written: string[] = []
    const ids: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(original, { store: fakeStore() }), {
      input: asyncLines('/resume abcdef12-9999-0000', 'hello', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
      resumeRuntime: async (runtime, id) => {
        ids.push(id)
        return { ...runtime, engine: resumed }
      },
    })
    expect(code).toBe(0)
    expect(ids).toEqual(['abcdef12-9999-0000'])
    expect(written.join('')).toContain('resumed abcdef12')
    expect(written.join('')).toContain('from resumed')
    expect(written.at(-1)).toBe('Resume this session\n  raven resume abcdef12-9999-0000 --tui opentui\n')
    expect(submitted).toEqual(['resumed:hello'])
  })

  test('resume with a pending row replays permission_ask without submitMessage', async () => {
    const submitted: string[] = []
    const answers: Array<'allow' | 'deny' | 'allow_always'> = []
    const ask = createAskBridge()
    const event: Extract<StreamEvent, { type: 'permission_ask' }> = {
      type: 'permission_ask',
      id: 'call_1',
      tool: 'Bash',
      input: { command: 'ls' },
      message: 'Run ls?',
    }
    const original = fakeEngine(makeSession(), async function* (text) {
      submitted.push(`original:${text}`)
      return { reason: 'completed' }
    })
    const resumed = fakeEngine(
      makeSession({ id: 'abcdef12-9999-0000' }),
      async function* (text) {
        submitted.push(`resumed:${text}`)
        return { reason: 'completed' }
      },
    )
    resumed.replayPendingAsks = async function* () {
      yield event
      answers.push(await ask.ask(event, new AbortController().signal))
    }
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(original, { ask, store: fakeStore() }), {
      input: asyncLines('/resume abcdef12-9999-0000', 'n', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
      resumeRuntime: async (runtime) => ({ ...runtime, engine: resumed }),
    })
    expect(code).toBe(0)
    expect(answers).toEqual(['deny'])
    expect(submitted).toEqual([])
    const out = written.join('')
    expect(out).toContain('resumed abcdef12')
    expect(out).toContain('permission_ask  Bash')
    expect(out).toContain('Allow Bash?')
    expect(out).toContain('Run ls?')
  })

  test('first-paint replay abort is caught and does not tear down the app', async () => {
    const submitted: string[] = []
    const event: Extract<StreamEvent, { type: 'permission_ask' }> = {
      type: 'permission_ask',
      id: 'call_1',
      tool: 'Bash',
      input: { command: 'ls' },
      message: 'Run ls?',
    }
    const engine = fakeEngine(makeSession(), async function* (text) {
      submitted.push(text)
      return { reason: 'completed' }
    })
    engine.replayPendingAsks = async function* () {
      yield event
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    }
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine), {
      input: asyncLines('/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(submitted).toEqual([])
    const out = written.join('')
    expect(out).toContain('permission_ask  Bash')
    expect(out).toContain('aborted')
  })

  test('/resume replay abort is caught and does not tear down the app', async () => {
    const submitted: string[] = []
    const event: Extract<StreamEvent, { type: 'permission_ask' }> = {
      type: 'permission_ask',
      id: 'call_1',
      tool: 'Bash',
      input: { command: 'ls' },
      message: 'Run ls?',
    }
    const original = fakeEngine(makeSession(), async function* (text) {
      submitted.push(`original:${text}`)
      return { reason: 'completed' }
    })
    const resumed = fakeEngine(
      makeSession({ id: 'abcdef12-9999-0000' }),
      async function* (text) {
        submitted.push(`resumed:${text}`)
        return { reason: 'completed' }
      },
    )
    resumed.replayPendingAsks = async function* () {
      yield event
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    }
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(original, { store: fakeStore() }), {
      input: asyncLines('/resume abcdef12-9999-0000', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
      resumeRuntime: async (runtime) => ({ ...runtime, engine: resumed }),
    })
    expect(code).toBe(0)
    expect(submitted).toEqual([])
    const out = written.join('')
    expect(out).toContain('resumed abcdef12')
    expect(out).toContain('permission_ask  Bash')
    expect(out).toContain('aborted')
  })

  test('first paint replays permission_ask without submitMessage', async () => {
    const submitted: string[] = []
    const answers: Array<'allow' | 'deny' | 'allow_always'> = []
    const ask = createAskBridge()
    const event: Extract<StreamEvent, { type: 'permission_ask' }> = {
      type: 'permission_ask',
      id: 'call_1',
      tool: 'Bash',
      input: { command: 'ls' },
      message: 'Run ls?',
    }
    const engine = fakeEngine(makeSession(), async function* (text) {
      submitted.push(text)
      return { reason: 'completed' }
    })
    engine.replayPendingAsks = async function* () {
      yield event
      answers.push(await ask.ask(event, new AbortController().signal))
    }
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { ask }), {
      input: asyncLines('n', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(answers).toEqual(['deny'])
    expect(submitted).toEqual([])
    const out = written.join('')
    expect(out).toContain('permission_ask  Bash')
    expect(out).toContain('Allow Bash?')
    expect(out).toContain('Run ls?')
  })

  test('/resume <id> prints the error when resume fails', async () => {
    const written: string[] = []
    const code = await runOpenTuiApp(
      fakeRuntime(fakeEngine(makeSession(), emptyTurn), { store: fakeStore() }),
      {
        input: asyncLines('/resume missing', '/quit'),
        write: (chunk) => {
          written.push(chunk)
        },
        resumeRuntime: async () => {
          throw new Error('session not found: missing')
        },
      },
    )
    expect(code).toBe(0)
    expect(written.join('')).toContain('session not found: missing')
    expect(written.join('')).not.toContain('resumed ')
  })

  test('/help lists slash commands', async () => {
    const written: string[] = []
    const code = await runOpenTuiApp(
      fakeRuntime(fakeEngine(makeSession(), emptyTurn), { store: fakeStore() }),
      {
        input: asyncLines('/help', '/quit'),
        write: (chunk) => {
          written.push(chunk)
        },
      },
    )
    expect(code).toBe(0)
    expect(written.join('')).toContain('/resume')
    expect(written.join('')).toContain('/quit')
    expect(written.join('')).toContain('/clear')
    expect(written.join('')).toContain('/model')
  })

  test('/team-onboarding starts a turn with the scan JSON', async () => {
    const prompts: string[] = []
    const engine = fakeEngine(makeSession(), async function* (text: string) {
      prompts.push(text)
      return { reason: 'completed' }
    })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { store: fakeStore() }), {
      input: asyncLines('/team-onboarding', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(prompts[0] ?? '').toContain('Walk this human')
    expect(prompts[0] ?? '').toContain('"teamName"')
    expect(written.join('')).not.toContain('unknown command')
  })

  test('/stop and /cancel abort the engine', async () => {
    let aborted = 0
    const engine = fakeEngine(makeSession(), emptyTurn)
    engine.abort = () => {
      aborted += 1
    }
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { store: fakeStore() }), {
      input: asyncLines('/stop', '/cancel', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(aborted).toBe(2)
    expect(written.join('')).toContain('nothing to stop')
    expect(written.join('')).not.toContain('unknown command')
  })

  test('idle parent /stop with descendant work prints stopped', async () => {
    const engine = fakeEngine(makeSession(), emptyTurn)
    engine.whenTreeStop = async () => ({ descendantWork: true, thisSessionWork: false })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { store: fakeStore() }), {
      input: asyncLines('/stop', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(written.join('')).toContain('stopped')
    expect(written.join('')).not.toContain('nothing to stop')
  })

  test('idle parent /stop with this-session leftover work prints stopped', async () => {
    const engine = fakeEngine(makeSession(), emptyTurn)
    engine.whenTreeStop = async () => ({ descendantWork: false, thisSessionWork: true })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { store: fakeStore() }), {
      input: asyncLines('/stop', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(written.join('')).toContain('stopped')
    expect(written.join('')).not.toContain('nothing to stop')
  })

  test('second /stop within 3s kills background tasks', async () => {
    const engine = fakeEngine(makeSession(), emptyTurn)
    let killed = 0
    engine.tasks.register({
      command: 'sleep 30',
      outputFile: '/tmp/raven-bg.log',
      kill: () => {
        killed += 1
      },
    })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { store: fakeStore() }), {
      input: asyncLines('/stop', '/stop', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(killed).toBe(1)
    expect(written.join('')).toContain('killed 1 background task')
    expect(engine.tasks.list().some((task) => task.status === 'killed')).toBe(true)
  })

  test('/diff opens a pinned file panel and /diff again closes it', async () => {
    const written: string[] = []
    const views: string[] = []
    const code = await runOpenTuiApp(
      fakeRuntime(fakeEngine(makeSession(), emptyTurn), { store: fakeStore() }),
      {
        input: asyncLines('/diff', 'hello stays a prompt', '/diff', '/quit'),
        write: (chunk) => {
          written.push(chunk)
        },
        loadGitDiff: () => {
          views.push('load')
          return {
            kind: 'files',
            files: [
              {
                path: 'a.ts',
                staged: false,
                unstaged: true,
                patch: 'diff --git a/a.ts b/a.ts\n+new\n',
              },
              {
                path: 'b.ts',
                staged: true,
                unstaged: false,
                patch: 'diff --git a/b.ts b/b.ts\n+other\n',
              },
            ],
          }
        },
      },
    )
    expect(code).toBe(0)
    const out = written.join('')
    expect(out).toContain('diff  2 files')
    expect(out).toContain('> a.ts  unstaged')
    expect(out).toContain('  b.ts  staged')
    expect(out).toContain('+new')
    expect(out).toContain('diff closed')
    expect(views.length).toBeGreaterThan(0)
    expect(out).not.toContain('unknown command')
  })

  test('/diff 2 selects the second file', async () => {
    const written: string[] = []
    const code = await runOpenTuiApp(
      fakeRuntime(fakeEngine(makeSession(), emptyTurn), { store: fakeStore() }),
      {
        input: asyncLines('/diff 2', '/quit'),
        write: (chunk) => {
          written.push(chunk)
        },
        loadGitDiff: () => ({
          kind: 'files',
          files: [
            {
              path: 'a.ts',
              staged: false,
              unstaged: true,
              patch: 'diff --git a/a.ts b/a.ts\n+new\n',
            },
            {
              path: 'b.ts',
              staged: true,
              unstaged: false,
              patch: 'diff --git a/b.ts b/b.ts\n+other\n',
            },
          ],
        }),
      },
    )
    expect(code).toBe(0)
    const out = written.join('')
    expect(out).toContain('> b.ts  staged')
    expect(out).toContain('+other')
    expect(out).not.toContain('+new')
  })

  test('/clear and /new keep the engine id and later turns use it', async () => {
    const submitted: string[] = []
    const session = makeSession({ id: 'sess_opentui' })
    let clears = 0
    let opened = 0
    const engine = fakeEngine(session, async function* (text) {
      submitted.push(`${session.id}:${text}`)
      yield { type: 'text_delta', text: 'from same' }
      return { reason: 'completed' }
    })
    engine.clearKeepId = async () => {
      clears += 1
      return { ok: true, notice: 'session cleared' }
    }
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { store: fakeStore() }), {
      input: asyncLines('/clear', 'hello', '/new', 'again', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
      openNewSession: async (runtime) => {
        opened += 1
        return runtime
      },
    })
    expect(code).toBe(0)
    expect(written.join('')).toContain('cleared session sess_ope')
    expect(written.join('')).not.toContain('new session')
    expect(written.join('')).toContain('from same')
    expect(submitted).toEqual(['sess_opentui:hello', 'sess_opentui:again'])
    expect(clears).toBe(2)
    expect(opened).toBe(0)
  })

  test('/clear persist-fail leaves the previous view text', async () => {
    const session = makeSession({ id: 'sess_opentui' })
    const engine = fakeEngine(session, async function* () {
      yield { type: 'text_delta', text: 'keep-me' }
      return { reason: 'completed' }
    })
    engine.clearKeepId = async () => ({ ok: false, notice: 'clear persist failed' })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { store: fakeStore() }), {
      input: asyncLines('hello', '/clear', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(written.join('')).toContain('keep-me')
    expect(written.join('')).toContain('clear persist failed')
    expect(written.join('')).not.toContain('cleared session')
  })

  test('/queue edit replaces a pending prompt in place', async () => {
    let finishTurn!: () => void
    let finishQueue!: () => void
    const activeTurn = new Promise<void>((resolve) => { finishTurn = resolve })
    const queueFinished = new Promise<void>((resolve) => { finishQueue = resolve })
    const submitted: string[] = []
    const engine = fakeEngine(makeSession(), async function* (text) {
      submitted.push(text)
      if (submitted.length === 1) await activeTurn
      if (submitted.length === 3) finishQueue()
      return { reason: 'completed' }
    })
    const input = async function* () {
      yield '/loop 1 active prompt'
      yield 'pending prompt'
      yield 'last prompt'
      yield '/queue edit 1 revised prompt'
      finishTurn()
      await queueFinished
      yield '/quit'
    }
    const written: string[] = []
    expect(await runOpenTuiApp(fakeRuntime(engine), { input: input(), write: (chunk) => written.push(chunk) })).toBe(0)
    expect(written.join('')).toContain('1. revised prompt\n2. last prompt')
    expect(submitted).toEqual(['active prompt\n\n[loop 1/1]', 'revised prompt', 'last prompt'])
  })

  test('/model prints or persists the session model', async () => {
    const session = makeSession({ model: 'dummy' })
    const store = fakeStore([session])
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(fakeEngine(session, emptyTurn), { store }), {
      input: asyncLines('/model', '/model anthropic/claude-sonnet-4', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(written.join('')).toContain('model dummy')
    expect(written.join('')).toContain('model anthropic/claude-sonnet-4')
    expect(session.model).toBe('anthropic/claude-sonnet-4')
    expect(store.upserts.at(-1)?.model).toBe('anthropic/claude-sonnet-4')
  })

  test('/reload /tasks /permissions /context /cost /mcp print status', async () => {
    const session = makeSession({ compactGeneration: 2, model: 'dummy' })
    const store = fakeStore([session], {
      messages: {
        [session.id]: [
          { id: 'u1', role: 'user', blocks: [{ type: 'text', text: 'hi' }], createdAt: 1 },
          { id: 'a1', role: 'assistant', blocks: [{ type: 'text', text: 'yo' }], createdAt: 2 },
        ],
      },
    })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(fakeEngine(session, emptyTurn), { store }), {
      input: asyncLines(
        '/reload',
        '/tasks',
        '/permissions',
        '/context',
        '/cost',
        '/mcp',
        '/skills',
        '/config',
        '/quit',
      ),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    const out = written.join('')
    expect(out).toContain('skills reloaded')
    expect(out).toContain('no background tasks')
    expect(out).toContain('no extra rules')
    expect(out).toContain('compact 2  messages 2')
    expect(out).toContain('compact 2')
    expect(out).toContain('no mcp servers')
    expect(out).not.toContain('unknown command')
  })

  test('bare /retry restores droppedText and empty enter resubmits it', async () => {
    const submitted: string[] = []
    const engine = fakeEngine(makeSession(), async function* (text) {
      submitted.push(text)
      return { reason: 'completed' }
    })
    engine.rewindLast = async () => ({
      ok: true,
      notice: 'dropped 2 messages',
      droppedText: 'old prompt',
    })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine), {
      input: asyncLines('/retry', '', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(submitted).toEqual(['old prompt'])
    expect(written.join('')).toContain('dropped 2 messages')
  })

  test('bare /retry restores droppedText when rewind reset fails', async () => {
    const submitted: string[] = []
    const engine = fakeEngine(makeSession(), async function* (text) {
      submitted.push(text)
      return { reason: 'completed' }
    })
    engine.rewindLast = async () => ({
      ok: false,
      notice: 'rewind reset failed: git reset failed',
      droppedText: 'old prompt',
    })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine), {
      input: asyncLines('/retry', '', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    expect(submitted).toEqual(['old prompt'])
    expect(written.join('')).toContain('rewind reset failed:')
  })

  test('a prompt refused by a pending rewind reset returns to the composer and starts nothing else', async () => {
    const submitted: string[] = []
    const engine = fakeEngine(makeSession(), async function* (text) {
      submitted.push(text)
      if (submitted.length > 1) return { reason: 'completed' }
      yield { type: 'status', message: 'not run', level: 'warning' }
      return { reason: 'rewind_pending', error: 'not run' }
    })
    let steering = ['steered']
    engine.drainSteering = () => steering.splice(0)
    const store = fakeStore()
    let mail = ['child done']
    store.peekAgentMail = async () => mail
    const written: string[] = []
    async function* lines() {
      yield 'fix it'
      expect(submitted).toEqual(['fix it'])
      expect(steering).toEqual(['steered'])
      steering = []
      mail = []
      yield ''
      yield '/quit'
    }
    await runOpenTuiApp(fakeRuntime(engine, { store }), { input: lines(), write: (chunk) => { written.push(chunk) } })
    expect(submitted).toEqual(['fix it', 'fix it'])
    expect(written.join('')).toContain('not run')
  })

  test('/retry with text resubmits the arg and does not use droppedText', async () => {
    const submitted: string[] = []
    const engine = fakeEngine(makeSession(), async function* (text) {
      submitted.push(text)
      return { reason: 'completed' }
    })
    engine.rewindLast = async () => ({
      ok: true,
      notice: 'dropped 2 messages',
      droppedText: 'old prompt',
    })
    const code = await runOpenTuiApp(fakeRuntime(engine), {
      input: asyncLines('/retry new prompt', '/quit'),
      write: () => {},
    })
    expect(code).toBe(0)
    expect(submitted).toEqual(['new prompt'])
  })

  test('/branch 3 reprints the path under the notice and does not submit again', async () => {
    const submitted: string[] = []
    const branched: string[] = []
    const u1: Message = {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'one' }],
      createdAt: 1,
    }
    const a1: Message = {
      id: 'a1',
      role: 'assistant',
      blocks: [{ type: 'text', text: 'two' }],
      createdAt: 2,
    }
    const u2: Message = {
      id: 'u2',
      role: 'user',
      blocks: [{ type: 'text', text: 'three' }],
      createdAt: 3,
    }
    const session = makeSession()
    const engine = fakeEngine(session, async function* (text) {
      submitted.push(text)
      return { reason: 'completed' }
    })
    engine.branchAt = async (id: string) => {
      branched.push(id)
      return { ok: true, messages: [u1, a1] }
    }
    const store = fakeStore([session], {
      messages: { [session.id]: [u1, a1, u2] },
      branchNodes: {
        [session.id]: [
          { message: u1, parentId: null },
          { message: a1, parentId: 'u1' },
          { message: u2, parentId: 'a1' },
        ],
      },
    })
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(engine, { store }), {
      input: asyncLines('hello', '/branch 3', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    const out = written.join('')
    expect(out).toContain('you  hello')
    expect(out).toContain('branched at 2 assistant')
    expect(out).toContain('* 2 assistant  two')
    const noticeAt = out.indexOf('branched at 2 assistant')
    expect(out.slice(0, noticeAt)).toContain('you  hello')
    expect(out.slice(noticeAt)).toContain('* 2 assistant  two')
    expect(branched).toEqual(['a1'])
    expect(submitted).toEqual(['hello'])
  })

  test('/add-dir /effort /agents /hooks are not unknown', async () => {
    const written: string[] = []
    const code = await runOpenTuiApp(fakeRuntime(fakeEngine(makeSession(), emptyTurn)), {
      input: asyncLines('/add-dir ../pkg', '/effort high', '/agents', '/hooks', '/quit'),
      write: (chunk) => {
        written.push(chunk)
      },
    })
    expect(code).toBe(0)
    const out = written.join('')
    expect(out).toContain('this slash does not add a root; use the AddDir tool or --add-dir: ../pkg')
    expect(out).toContain('effort high (hint only; does not persist — use --effort)')
    expect(out).toContain('general')
    expect(out).toContain('PreToolUse')
    expect(out).not.toContain('unknown command')
  })
})

async function* emptyTurn(): AsyncGenerator<StreamEvent, RoundEnd> {
  return { reason: 'completed' }
}
