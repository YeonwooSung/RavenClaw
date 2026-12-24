import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../session/memory-store'
import { createSqliteStore } from '../session/sqlite-store'
import { createSessionEngine } from '../loop/session-engine'
import type {
  CompactPolicy,
  ModelProfile,
  PermissionDecision,
  Provider,
  ProviderChunk,
  ProviderRequest,
  SessionEngineOptions,
  SessionRecord,
  StreamEvent,
  Tool,
  ToolContext,
} from '../types'
import { createPlanModeTools } from '../tools/plan-mode'
import { denyText } from '../loop/pairing'
import { createAgentTool } from '../orchestration/agent-tool'
import { addDirTool } from '../tools/add-dir'
import { applyPatchTool } from '../tools/apply-patch'
import { editTool } from '../tools/edit'
import { readTool } from '../tools/read'
import { writeTool } from '../tools/write'

const TEST_DIR = mkdtempSync(join(tmpdir(), 'raven-test-cwd-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

function defaultModel(): ModelProfile {
  return {
    id: 'dummy',
    contextWindow: 32_000,
    reserveOutputTokens: 3_200,
    inputUsdPerMTok: 0,
    outputUsdPerMTok: 0,
    cacheReadUsdPerMTok: 0,
    cacheWriteUsdPerMTok: 0,
    supportsThinking: false,
  }
}

function defaultCompact(): CompactPolicy {
  return {
    enabled: true,
    autoCompactBuffer: 13_000,
    blockingBufferWhenManual: 3_000,
    protectLastMessages: 20,
    keepRecentFiles: 5,
    maxCharsPerRestoredFile: 5_000,
    maxCharsRestoredFilesTotal: 50_000,
    maxCharsPerRestoredSkill: 5_000,
    maxCharsRestoredSkillsTotal: 25_000,
    maxConsecutiveFailures: 3,
    llmSummarize: false,
  }
}

function makeSession(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 'sess_perm',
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

type StreamScript = ProviderChunk[] | ((req: ProviderRequest, signal: AbortSignal) => AsyncIterable<ProviderChunk>)

function createFakeProvider(scripts: StreamScript[]): Provider {
  const queue = [...scripts]
  return {
    id: 'fake',
    apiMode: 'openai_compat',
    profile(model: string) {
      return { ...defaultModel(), id: model }
    },
    async *stream(req: ProviderRequest, signal: AbortSignal) {
      const script = queue.shift()
      if (!script) {
        yield { type: 'stop' as const, reason: null }
        return
      }
      const chunks = typeof script === 'function' ? script(req, signal) : script
      for await (const chunk of chunks) {
        if (signal.aborted) return
        yield chunk
      }
    },
  }
}

function textThenStop(text: string): ProviderChunk[] {
  return [
    { type: 'text_delta', text },
    { type: 'stop', reason: 'end' },
  ]
}

function toolThenStop(id: string, name: string, input: unknown): ProviderChunk[] {
  return [
    { type: 'tool_call', id, name, input },
    { type: 'stop', reason: 'tool_use' },
  ]
}

function mockTool(opts: {
  name: string
  check: PermissionDecision | ((input: unknown) => PermissionDecision)
  execute?: (input: unknown, ctx: ToolContext) => Promise<string> | string
  readOnly?: boolean
}): Tool & { executeCount: number } {
  const tool = {
    name: opts.name,
    description: opts.name,
    inputSchema: { type: 'object' },
    executeCount: 0,
    parse(input: unknown) {
      return { ok: true as const, value: input }
    },
    isConcurrencySafe() {
      return true
    },
    isReadOnly() {
      return opts.readOnly ?? false
    },
    async checkPermissions(input: unknown) {
      return typeof opts.check === 'function' ? opts.check(input) : opts.check
    },
    async execute(input: unknown, ctx: ToolContext) {
      tool.executeCount += 1
      if (opts.execute) return opts.execute(input, ctx)
      return 'ok'
    },
  }
  return tool
}

async function collect(
  gen: AsyncGenerator<StreamEvent, import('../types').RoundEnd>,
): Promise<{ events: StreamEvent[]; result: import('../types').RoundEnd }> {
  const events: StreamEvent[] = []
  while (true) {
    const next = await gen.next()
    if (next.done) return { events, result: next.value }
    events.push(next.value)
  }
}

function engineOpts(over: {
  provider: Provider
  store: ReturnType<typeof createMemoryStore>
  tools?: Tool[]
  session?: SessionRecord
  askUser?: SessionEngineOptions['askUser']
  messages?: SessionEngineOptions['messages']
}): SessionEngineOptions {
  const session = over.session ?? makeSession()
  return {
    session,
    provider: over.provider,
    store: over.store,
    tools: over.tools ?? [],
    compact: defaultCompact(),
    model: defaultModel(),
    maxRounds: 8,
    askUser: over.askUser ?? (async () => 'deny'),
    ...(over.messages ? { messages: over.messages } : {}),
  }
}

describe('permission pipeline in queryLoop', () => {
  test('external reads and edits require one-time approval even with an allow rule', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raven-external-edit-'))
    const cwd = join(dir, 'workspace')
    const target = join(dir, 'note.txt')
    mkdirSync(cwd)
    writeFileSync(target, 'before')
    const store = createMemoryStore()
    const session = makeSession({ cwd, permissionMode: 'acceptEdits' })
    await store.createSession(session)
    await store.setPermissionRules(session.id, [{ id: 'existing', sessionId: session.id, tool: 'Edit', spec: {}, behavior: 'allow' }])
    const path = '../note.txt'
    const approved: string[] = []
    const engine = await createSessionEngine(engineOpts({
      session, store, tools: [readTool, editTool],
      provider: createFakeProvider([
        toolThenStop('read', 'Read', { path }),
        toolThenStop('edit', 'Edit', { path, old_string: 'before', new_string: 'after' }),
        toolThenStop('deny', 'Edit', { path, old_string: 'after', new_string: 'denied' }),
        textThenStop('done'),
      ]),
      askUser: async (event) => {
        expect(event.allowOnce).toBe(true)
        expect(event.message).toContain(JSON.stringify(realpathSync(target)))
        approved.push(event.id)
        return event.id === 'deny' ? 'deny' : 'allow_always'
      },
    }))
    try {
      await collect(engine.submitMessage('Edit the external file.'))
      expect(approved).toEqual(['read', 'edit', 'deny'])
      expect(readFileSync(target, 'utf8')).toBe('after')
      expect(await store.listPermissionRules(session.id)).toHaveLength(1)
      expect(engine.fileHistory.pendingCount()).toBe(0)
    } finally {
      await engine.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.each(['default', 'dontAsk'] as const)('a changed external symlink blocks a mixed patch in %s', async (permissionMode) => {
    const dir = mkdtempSync(join(tmpdir(), 'raven-external-patch-'))
    const cwd = join(dir, 'workspace')
    mkdirSync(cwd)
    const link = join(cwd, 'link')
    const existing = join(dir, 'destination')
    mkdirSync(existing)
    // Use a symlink to a directory so both candidate files can still be absent.
    const parent = join(dir, 'initial')
    mkdirSync(parent)
    symlinkSync(parent, link)
    const store = createMemoryStore()
    const session = makeSession({ cwd, permissionMode })
    await store.createSession(session)
    function replaceLink() {
      unlinkSync(link)
      symlinkSync(existing, link)
    }
    let checks = 0
    const patchTool: typeof applyPatchTool = {
      ...applyPatchTool,
      async checkPermissions(input, ctx) {
        checks += 1
        if (permissionMode === 'dontAsk' && checks === 2) replaceLink()
        return applyPatchTool.checkPermissions(input, ctx)
      },
    }
    const engine = await createSessionEngine({ ...engineOpts({
      session, store, tools: [patchTool],
      provider: createFakeProvider([
        toolThenStop('patch', 'ApplyPatch', { operations: [
          { type: 'create_file', path: 'inside.txt', diff: '+inside' },
          { type: 'create_file', path: 'link/approved.txt', diff: '+outside' },
        ] }),
        textThenStop('done'),
      ]),
      askUser: async () => {
        replaceLink()
        return 'allow'
      },
    }), interactiveDontAsk: true })
    try {
      const { events } = await collect(engine.submitMessage('Apply the patch.'))
      expect(events.some((event) => event.type === 'tool_result' && event.result.content.includes('target changed'))).toBe(true)
      for (const path of [join(cwd, 'inside.txt'), join(parent, 'approved.txt'), join(existing, 'approved.txt')]) {
        expect(existsSync(path)).toBe(false)
      }
    } finally {
      await engine.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('external Write creates parent directories with TUI dontAsk or explicit approval', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raven-external-write-'))
    const cwd = join(dir, 'workspace')
    mkdirSync(cwd)
    try {
      for (const { permissionMode, interactiveDontAsk, terminalBackend, writes } of [
        { permissionMode: 'dontAsk', interactiveDontAsk: false, terminalBackend: 'local', writes: false },
        { permissionMode: 'dontAsk', interactiveDontAsk: true, terminalBackend: 'local', writes: true },
        { permissionMode: 'dontAsk', interactiveDontAsk: true, terminalBackend: 'docker', writes: false },
        { permissionMode: 'plan', interactiveDontAsk: true, terminalBackend: 'local', writes: false },
        { permissionMode: 'default', interactiveDontAsk: true, terminalBackend: 'local', writes: true },
      ] as const) {
        const store = createMemoryStore()
        const session = makeSession({ cwd, permissionMode })
        await store.createSession(session)
        const path = `../new-dir/${permissionMode}-${interactiveDontAsk}-${terminalBackend}.txt`
        const target = join(cwd, path)
        const engine = await createSessionEngine({ ...engineOpts({
          session, store, tools: [writeTool],
          provider: createFakeProvider([toolThenStop('write', 'Write', { path, content: 'created' }), textThenStop('done')]),
          askUser: async () => 'allow',
        }), interactiveDontAsk, terminalBackend })
        try {
          const { events } = await collect(engine.submitMessage('Write the file.'))
          const asks = events.filter((event) => event.type === 'permission_ask')
          expect(asks).toHaveLength(permissionMode === 'default' ? 1 : 0)
          expect(existsSync(target)).toBe(writes)
          if (writes) expect(readFileSync(target, 'utf8')).toBe('created')
        } finally {
          await engine.close()
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('TUI dontAsk reads and edits external files while enforcing resolved deny rules and protected paths', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'raven-external-tui-')))
    const cwd = join(dir, 'workspace')
    const target = join(dir, 'note.txt')
    const denied = join(dir, 'denied.txt')
    const protectedPath = join(dir, '.zshrc')
    mkdirSync(cwd)
    writeFileSync(target, 'before')
    writeFileSync(denied, 'denied content')
    writeFileSync(protectedPath, 'protected content')
    symlinkSync(denied, join(cwd, 'denied-link'))
    const store = createMemoryStore()
    const session = makeSession({ cwd, permissionMode: 'dontAsk' })
    await store.createSession(session)
    await store.setPermissionRules(session.id, [{
      id: 'deny-target', sessionId: session.id, behavior: 'deny', tool: 'Read', spec: { path: denied },
    }])
    const engine = await createSessionEngine({
      ...engineOpts({
        session, store, tools: [readTool, editTool],
        provider: createFakeProvider([
          toolThenStop('read', 'Read', { path: '../note.txt' }),
          toolThenStop('edit', 'Edit', { path: '../note.txt', old_string: 'before', new_string: 'after' }),
          toolThenStop('denied', 'Read', { path: 'denied-link' }),
          toolThenStop('protected', 'Read', { path: '../.zshrc' }),
          textThenStop('done'),
        ]),
      }),
      interactiveDontAsk: true,
    })
    try {
      const { events } = await collect(engine.submitMessage('Edit the external file.'))
      expect(events.some((event) => event.type === 'permission_ask')).toBe(false)
      expect(readFileSync(target, 'utf8')).toBe('after')
      expect(engine.fileHistory.pendingCount()).toBe(0)
      const results = (await store.loadSession(session.id)).messages.filter((message) => message.role === 'tool')
      expect(results.map(({ toolUseId, ok }) => [toolUseId, ok])).toEqual([
        ['read', true], ['edit', true], ['denied', false], ['protected', false],
      ])
    } finally {
      await engine.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('switching to dontAsk dismisses a live approval and keeps the turn running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raven-permission-switch-'))
    const cwd = join(dir, 'workspace')
    mkdirSync(cwd)
    writeFileSync(join(dir, 'note.txt'), 'external note')
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    let askSignal: AbortSignal | undefined
    const engine = await createSessionEngine({
      ...engineOpts({
        session, store, tools: [readTool],
        provider: createFakeProvider([
          toolThenStop('before-switch', 'Read', { path: '../note.txt' }),
          toolThenStop('after-switch', 'Read', { path: '../note.txt' }),
          textThenStop('done'),
        ]),
        askUser: async (_event, signal) => {
          askSignal = signal
          return new Promise(() => {})
        },
      }),
      interactiveDontAsk: true,
    })
    try {
      const turn = engine.submitMessage('Read the external note.')
      let next = await turn.next()
      while (!next.done && next.value.type !== 'permission_ask') next = await turn.next()
      expect(next.done).toBe(false)
      await engine.setPermissionMode('dontAsk')
      const { events, result } = await collect(turn)
      expect(askSignal?.aborted).toBe(true)
      expect(result).toEqual({ reason: 'completed' })
      expect(events.some((event) => event.type === 'permission_ask')).toBe(false)
      const results = (await store.loadSession(session.id)).messages.filter((message) => message.role === 'tool')
      expect(results.map(({ toolUseId, ok }) => [toolUseId, ok])).toEqual([
        ['before-switch', false], ['after-switch', true],
      ])
      expect(await store.listPendingAsks(session.id)).toEqual([])
    } finally {
      await engine.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('"always" on a protected config write applies once, and rules never skip the next ask', async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'raven-protected-config-')))
    const store = createMemoryStore()
    const session = makeSession({ cwd, permissionMode: 'acceptEdits' })
    await store.createSession(session)
    const path = '.ravenclaw/agents/a.md'
    const asked: Array<boolean | undefined> = []
    const engine = await createSessionEngine(engineOpts({
      session, store, tools: [writeTool],
      provider: createFakeProvider([
        toolThenStop('first', 'Write', { path, content: 'one' }),
        toolThenStop('second', 'Write', { path, content: 'two' }),
        textThenStop('done'),
      ]),
      askUser: async (event) => {
        asked.push(event.allowOnce)
        return event.id === 'first' ? 'allow_always' : 'deny'
      },
    }))
    try {
      await collect(engine.submitMessage('Write the agent.'))
      expect(asked).toEqual([true, true])
      expect(readFileSync(join(cwd, path), 'utf8')).toBe('one')
      expect(await store.listPermissionRules(session.id)).toEqual([])
    } finally {
      await engine.close()
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('"always" with a damaged rules file runs the call once, says why, and keeps the file', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'raven-damaged-rules-')))
    const savedHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = dir
    writeFileSync(join(dir, 'project-permissions.json'), '{')
    const store = createMemoryStore()
    const session = makeSession({ cwd: dir })
    await store.createSession(session)
    const tool: Tool = {
      ...writeTool as Tool,
      checkPermissions: async () => ({ behavior: 'ask', message: 'Write?', saveAs: 'project' }),
    }
    const engine = await createSessionEngine(engineOpts({
      session, store, tools: [tool],
      provider: createFakeProvider([toolThenStop('w', 'Write', { path: 'a.txt', content: 'one' }), textThenStop('done')]),
      askUser: async () => 'allow_always',
    }))
    try {
      const { events } = await collect(engine.submitMessage('Write.'))
      expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('one')
      expect(events).toContainEqual({ type: 'status', level: 'warning', message: expect.stringContaining('not a valid rules file') as unknown as string })
      expect(readFileSync(join(dir, 'project-permissions.json'), 'utf8')).toBe('{')
    } finally {
      await engine.close()
      if (savedHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = savedHome
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('TUI dontAsk writes an ordinary external file but not RAVENCLAW_HOME config', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'raven-protected-home-')))
    const cwd = join(dir, 'workspace')
    const home = join(dir, 'home')
    mkdirSync(cwd)
    mkdirSync(home)
    const savedHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    const store = createMemoryStore()
    const session = makeSession({ cwd, permissionMode: 'dontAsk' })
    await store.createSession(session)
    const engine = await createSessionEngine({ ...engineOpts({
      session, store, tools: [writeTool],
      provider: createFakeProvider([
        toolThenStop('rules', 'Write', { path: join(home, 'permissions.json'), content: '[]' }),
        toolThenStop('note', 'Write', { path: join(dir, 'note.txt'), content: 'ok' }),
        textThenStop('done'),
      ]),
    }), interactiveDontAsk: true })
    try {
      const { events } = await collect(engine.submitMessage('Write both.'))
      expect(events.some((event) => event.type === 'permission_ask')).toBe(false)
      expect(existsSync(join(home, 'permissions.json'))).toBe(false)
      expect(readFileSync(join(dir, 'note.txt'), 'utf8')).toBe('ok')
    } finally {
      await engine.close()
      if (savedHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = savedHome
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.each(['Agent', 'AddDir'] as const)('TUI dontAsk keeps added-directory config protected through %s', async (via) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'raven-protected-extra-')))
    const cwd = join(dir, 'workspace')
    const extra = join(dir, 'extra')
    mkdirSync(cwd)
    mkdirSync(extra)
    const config = join(extra, '.ravenclaw/permissions.json')
    const note = join(extra, 'note.txt')
    const store = createMemoryStore()
    const session = makeSession({ cwd, permissionMode: 'dontAsk' })
    await store.createSession(session)
    await store.setPermissionRules(session.id, [{ id: 'via', sessionId: session.id, tool: via, spec: {}, behavior: 'allow' }])
    const writes = [
      toolThenStop('config', 'Write', { path: config, content: '[]' }),
      toolThenStop('note', 'Write', { path: note, content: 'ok' }),
      textThenStop('done'),
    ]
    const provider = createFakeProvider(via === 'Agent'
      ? [toolThenStop('agent', 'Agent', { prompt: 'go', description: 'write' }), ...writes, textThenStop('done')]
      : [toolThenStop('add', 'AddDir', { path: extra }), textThenStop('added'), ...writes])
    let asks = 0
    const askUser: SessionEngineOptions['askUser'] = async () => {
      asks += 1
      return 'deny'
    }
    const agent = createAgentTool({
      store, provider, tools: [writeTool], compact: defaultCompact(), model: defaultModel(), askUser,
    })
    const engine = await createSessionEngine({
      ...engineOpts({ session, store, provider, tools: [writeTool, addDirTool, agent], askUser }),
      interactiveDontAsk: true,
      ...(via === 'Agent' ? { additionalDirectories: [extra] } : {}),
    })
    try {
      await collect(engine.submitMessage('Start.'))
      if (via === 'AddDir') await collect(engine.submitMessage('Write both.'))
      expect(readFileSync(note, 'utf8')).toBe('ok')
      expect(existsSync(config)).toBe(false)
      expect(asks).toBe(0)
    } finally {
      await engine.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a protected config ask stays one-time when replayed from SQLite', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'raven-protected-replay-')))
    const cwd = join(dir, 'workspace')
    mkdirSync(cwd)
    const path = '.ravenclaw/agents/a.md'
    const store = createSqliteStore(join(dir, 'state.db')) as ReturnType<typeof createSqliteStore> & { close(): void }
    const session = makeSession({ cwd })
    await store.createSession(session)
    try {
      const first = await createSessionEngine(engineOpts({
        session, store, tools: [writeTool],
        provider: createFakeProvider([toolThenStop('write', 'Write', { path, content: 'one' })]),
        askUser: async () => { throw Object.assign(new Error('waiter expired'), { name: 'AskWaiterExpired' }) },
      }))
      try {
        await collect(first.submitMessage('Write the agent.'))
      } finally {
        await first.close()
      }
      const loaded = await store.loadSession(session.id)
      const next = await createSessionEngine(engineOpts({
        session: loaded.session, messages: loaded.messages, store, tools: [writeTool],
        provider: createFakeProvider([]), askUser: async () => 'allow_always',
      }))
      try {
        const asks: Array<boolean | undefined> = []
        for await (const event of next.replayPendingAsks()) {
          if (event.type === 'permission_ask') asks.push(event.allowOnce)
        }
        expect(asks).toEqual([true])
        expect(readFileSync(join(cwd, path), 'utf8')).toBe('one')
        expect(await store.listPermissionRules(session.id)).toEqual([])
      } finally {
        await next.close()
      }
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('replaying an approved external edit uses only the canonical read evidence saved in SQLite', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'raven-external-replay-')))
    const cwd = join(dir, 'workspace')
    const target = join(dir, 'note.txt')
    const path = join(cwd, 'note-link.txt')
    mkdirSync(cwd)
    writeFileSync(target, 'before')
    symlinkSync(target, path)
    const store = createSqliteStore(join(dir, 'state.db')) as ReturnType<typeof createSqliteStore> & { close(): void }
    const session = makeSession({ cwd })
    await store.createSession(session)
    const tools = [readTool, editTool]
    try {
      const first = await createSessionEngine(engineOpts({
        session, store, tools,
        provider: createFakeProvider([
          toolThenStop('read', 'Read', { path }),
          toolThenStop('edit', 'Edit', { path, old_string: 'before', new_string: 'after' }),
        ]),
        askUser: async (event) => {
          if (event.id === 'read') return 'allow'
          throw Object.assign(new Error('waiter expired'), { name: 'AskWaiterExpired' })
        },
      }))
      try {
        await collect(first.submitMessage('Edit the file.'))
        expect(readFileSync(target, 'utf8')).toBe('before')
        expect((await store.getPendingAsk('edit'))?.externalFiles).toEqual([{ path, target }])
      } finally {
        await first.close()
      }
      const loaded = await store.loadSession(session.id)
      const next = await createSessionEngine(engineOpts({
        session: loaded.session, messages: loaded.messages, store, tools,
        provider: createFakeProvider([]), askUser: async () => 'allow',
      }))
      try {
        const asks: boolean[] = []
        for await (const event of next.replayPendingAsks()) {
          if (event.type === 'permission_ask') asks.push(event.allowOnce === true)
        }
        expect(asks).toEqual([true])
        expect(readFileSync(target, 'utf8')).toBe('after')
      } finally {
        await next.close()
      }
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('1. acceptEdits + checkPermissions deny (path escape) stays deny', async () => {
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_accept_deny', permissionMode: 'acceptEdits' })
    await store.createSession(session)
    const edit = mockTool({
      name: 'Edit',
      check: { behavior: 'deny', reason: 'safety', message: 'path escape' },
    })
    const provider = createFakeProvider([
      toolThenStop('e1', 'Edit', { path: '../secret.txt', old_string: 'a', new_string: 'b' }),
      textThenStop('done'),
    ])
    const engine = await createSessionEngine(
      engineOpts({
        provider,
        store,
        session,
        tools: [edit],
        askUser: async () => 'allow',
      }),
    )

    const { events, result } = await collect(engine.submitMessage('edit outside'))
    expect(result).toEqual({ reason: 'completed' })
    expect(edit.executeCount).toBe(0)
    expect(events.some((e) => e.type === 'permission_ask')).toBe(false)

    const loaded = await store.loadSession(session.id)
    const toolMsg = loaded.messages.find(
      (m): m is Extract<import('../types').Message, { role: 'tool' }> =>
        m.role === 'tool' && m.toolUseId === 'e1',
    )
    expect(toolMsg?.ok).toBe(false)
    expect(toolMsg?.blocks[0]?.text).toBe(denyText('path escape'))
  })

  test('2. dontAsk + checkPermissions allow executes', async () => {
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_dontask_allow', permissionMode: 'dontAsk' })
    await store.createSession(session)
    const echo = mockTool({
      name: 'Echo',
      readOnly: true,
      check: { behavior: 'allow', reason: 'mode' },
      execute: async (input) => {
        const rec = input as { text?: string }
        return rec.text ?? 'ok'
      },
    })
    const provider = createFakeProvider([
      toolThenStop('c1', 'Echo', { text: 'ping' }),
      textThenStop('done'),
    ])
    const engine = await createSessionEngine(
      engineOpts({
        provider,
        store,
        session,
        tools: [echo],
        askUser: async () => 'deny',
      }),
    )

    const { result } = await collect(engine.submitMessage('echo'))
    expect(result).toEqual({ reason: 'completed' })
    expect(echo.executeCount).toBe(1)

    const loaded = await store.loadSession(session.id)
    const toolMsg = loaded.messages.find(
      (m): m is Extract<import('../types').Message, { role: 'tool' }> =>
        m.role === 'tool' && m.toolUseId === 'c1',
    )
    expect(toolMsg?.ok).toBe(true)
    expect(toolMsg?.blocks[0]?.text).toBe('ping')
  })

  test('3. two asks in one batch are sequential; results stay in arrival order', async () => {
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_two_ask' })
    await store.createSession(session)

    let firstEntered = 0
    let secondEntered = 0
    let firstActive = false
    let overlap = false
    let releaseFirst!: () => void
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstStarted!: () => void
    const firstSaw = new Promise<void>((resolve) => {
      firstStarted = resolve
    })

    const askA = mockTool({
      name: 'AskA',
      check: { behavior: 'ask', message: 'allow A?' },
      execute: () => 'A',
    })
    const askB = mockTool({
      name: 'AskB',
      check: { behavior: 'ask', message: 'allow B?' },
      execute: () => 'B',
    })

    const provider = createFakeProvider([
      [
        { type: 'tool_call', id: 'ask_1', name: 'AskA', input: {} },
        { type: 'tool_call', id: 'ask_2', name: 'AskB', input: {} },
        { type: 'stop', reason: 'tool_use' },
      ],
      textThenStop('done'),
    ])

    const engine = await createSessionEngine(
      engineOpts({
        provider,
        store,
        session,
        tools: [askA, askB],
        askUser: async (event) => {
          if (event.id === 'ask_1') {
            firstEntered += 1
            firstActive = true
            firstStarted()
            await firstHold
            firstActive = false
            return 'allow'
          }
          secondEntered += 1
          if (firstActive) overlap = true
          return 'allow'
        },
      }),
    )

    const drained = collect(engine.submitMessage('ask both'))
    await firstSaw
    expect(secondEntered).toBe(0)
    releaseFirst()
    const { events, result } = await drained

    expect(result).toEqual({ reason: 'completed' })
    expect(firstEntered).toBe(1)
    expect(secondEntered).toBe(1)
    expect(overlap).toBe(false)
    expect(askA.executeCount).toBe(1)
    expect(askB.executeCount).toBe(1)

    const asks = events.filter((e) => e.type === 'permission_ask')
    expect(asks.map((e) => (e.type === 'permission_ask' ? e.id : ''))).toEqual(['ask_1', 'ask_2'])

    const results = events.filter((e) => e.type === 'tool_result')
    expect(results.map((e) => (e.type === 'tool_result' ? e.id : ''))).toEqual(['ask_1', 'ask_2'])
    expect(
      results.map((e) => (e.type === 'tool_result' ? e.result.content : '')),
    ).toEqual(['A', 'B'])
  })

  test('EnterPlanMode upserts plan, mutating Edit is a deny tool message, ExitPlanMode restores', async () => {
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_plan_loop', permissionMode: 'acceptEdits' })
    await store.createSession(session)
    const { enter, exit } = createPlanModeTools(store)
    let editRan = 0
    const edit = mockTool({
      name: 'Edit',
      check: { behavior: 'allow', reason: 'mode' },
      execute: () => {
        editRan += 1
        return 'edited'
      },
    })
    const provider = createFakeProvider([
      toolThenStop('enter_1', 'EnterPlanMode', {}),
      toolThenStop('edit_1', 'Edit', { path: 'a.txt', old_string: 'a', new_string: 'b' }),
      toolThenStop('exit_1', 'ExitPlanMode', {}),
      textThenStop('done'),
    ])
    const engine = await createSessionEngine(
      engineOpts({
        provider,
        store,
        session,
        tools: [enter, exit, edit],
      }),
    )

    const { result } = await collect(engine.submitMessage('plan then edit'))
    expect(result).toEqual({ reason: 'completed' })
    expect(editRan).toBe(0)
    expect(engine.session.permissionMode).toBe('acceptEdits')
    expect(engine.session.prePlanMode).toBeUndefined()

    const loaded = await store.loadSession(session.id)
    const enterMsg = loaded.messages.find(
      (m): m is Extract<import('../types').Message, { role: 'tool' }> =>
        m.role === 'tool' && m.toolUseId === 'enter_1',
    )
    const editMsg = loaded.messages.find(
      (m): m is Extract<import('../types').Message, { role: 'tool' }> =>
        m.role === 'tool' && m.toolUseId === 'edit_1',
    )
    const exitMsg = loaded.messages.find(
      (m): m is Extract<import('../types').Message, { role: 'tool' }> =>
        m.role === 'tool' && m.toolUseId === 'exit_1',
    )
    expect(enterMsg?.ok).toBe(true)
    expect(enterMsg?.blocks[0]?.text).toBe('mode=plan')
    expect(editMsg?.ok).toBe(false)
    expect(editMsg?.blocks[0]?.text.startsWith('permission_denied:')).toBe(true)
    expect(exitMsg?.ok).toBe(true)
    expect(exitMsg?.blocks[0]?.text).toBe('mode=acceptEdits')
    expect(loaded.session.permissionMode).toBe('acceptEdits')
  })

  test('session engine hooks deny leftover ask', async () => {
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_file_hook' })
    await store.createSession(session)
    const bash = mockTool({
      name: 'Bash',
      check: { behavior: 'ask', message: 'allow bash?' },
    })
    const provider = createFakeProvider([
      toolThenStop('h1', 'Bash', { command: 'ls' }),
      textThenStop('done'),
    ])
    const engine = await createSessionEngine({
      ...engineOpts({
        provider,
        store,
        session,
        tools: [bash],
        askUser: async () => 'allow',
      }),
      hooks: [() => ({ behavior: 'deny', reason: 'hook', message: 'file hook' })],
    })

    const { events, result } = await collect(engine.submitMessage('run ls'))
    expect(result).toEqual({ reason: 'completed' })
    expect(bash.executeCount).toBe(0)
    expect(events.some((e) => e.type === 'permission_ask')).toBe(false)
    const loaded = await store.loadSession(session.id)
    const toolMsg = loaded.messages.find(
      (m): m is Extract<import('../types').Message, { role: 'tool' }> =>
        m.role === 'tool' && m.toolUseId === 'h1',
    )
    expect(toolMsg?.ok).toBe(false)
    expect(toolMsg?.blocks[0]?.text).toBe(
      `${denyText('file hook')}\nUse a permitted alternative or explain what approval is needed. Do not retry this command without new user direction.`,
    )
  })

  test('setPermissionMode upserts permissionMode and prePlanMode before return', async () => {
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_mode_set', permissionMode: 'default' })
    await store.createSession(session)
    const engine = await createSessionEngine(
      engineOpts({
        provider: createFakeProvider([]),
        store,
        session,
      }),
    )

    await engine.setPermissionMode('plan')
    expect(engine.session.permissionMode).toBe('plan')
    expect(engine.session.prePlanMode).toBe('default')
    const planned = await store.loadSession(session.id)
    expect(planned.session.permissionMode).toBe('plan')
    expect(planned.session.prePlanMode).toBe('default')

    await engine.setPermissionMode('default')
    expect(engine.session.permissionMode).toBe('default')
    expect(engine.session.prePlanMode).toBeUndefined()
    const restored = await store.loadSession(session.id)
    expect(restored.session.permissionMode).toBe('default')
    expect(restored.session.prePlanMode).toBeUndefined()
  })
})
