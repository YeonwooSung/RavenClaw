import { Verification } from './verification'
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PersistError,
  type CompactPolicy,
  type Message,
  type ModelProfile,
  type SessionRecord,
  type StreamEvent,
  type TodoItem,
  type Tool,
  type Turn,
} from '../types'
import { createMemoryStore } from '../session/memory-store'
import { todoJsonPath, todoWriteTool } from '../tools/todo'
import {
  assembleRequest,
  beginRound,
  buildAssistantMessage,
  persistAssistantOnce,
  persistResultsWithRetry,
  runToolRound,
  type LoopState,
} from './phases'

const TEST_DIR = mkdtempSync(join(tmpdir(), 'raven-test-cwd-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ravenclaw-phases-todo-'))
  tempDirs.push(root)
  return root
}

function sessionRecord(cwd: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 's1',
    createdAt: 1,
    updatedAt: 1,
    cwd,
    model: 'dummy',
    permissionMode: 'default',
    compactGeneration: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    funding: 'byok',
    ...over,
  }
}

async function drainToolRound(current: LoopState): Promise<{
  end: unknown
  events: StreamEvent[]
}> {
  const gen = runToolRound(current)
  const events: StreamEvent[] = []
  while (true) {
    const next = await gen.next()
    if (next.done) return { end: next.value, events }
    events.push(next.value)
  }
}

function toolResultText(row: Extract<Message, { role: 'tool' }> | undefined): string {
  const block = row?.blocks[0]
  return block?.type === 'text' ? block.text : ''
}

function model(over: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'dummy',
    contextWindow: 32_000,
    reserveOutputTokens: 128,
    inputUsdPerMTok: 0,
    outputUsdPerMTok: 0,
    cacheReadUsdPerMTok: 0,
    cacheWriteUsdPerMTok: 0,
    supportsThinking: false,
    ...over,
  }
}

function compact(): CompactPolicy {
  return {
    enabled: false,
    autoCompactBuffer: 100,
    blockingBufferWhenManual: 50,
    protectLastMessages: 2,
    keepRecentFiles: 1,
    maxCharsPerRestoredFile: 100,
    maxCharsRestoredFilesTotal: 100,
    maxCharsPerRestoredSkill: 100,
    maxCharsRestoredSkillsTotal: 100,
    maxConsecutiveFailures: 3,
    llmSummarize: false,
  }
}

function echo(): Tool {
  return {
    name: 'Echo',
    description: 'echo',
    inputSchema: { type: 'object' },
    parse(input) {
      return { ok: true, value: input }
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    async checkPermissions() {
      return { behavior: 'allow', reason: 'mode' }
    },
    async execute() {
      return 'ok'
    },
  }
}

function gated(): Tool {
  return {
    ...echo(),
    name: 'Gated',
    isEnabled() {
      return false
    },
  }
}

function turn(over: Partial<Turn> = {}): Turn {
  return {
    id: 't1',
    sessionId: 's1',
    messages: [
      {
        id: 'u1',
        role: 'user',
        blocks: [{ type: 'text', text: 'hi' }],
        createdAt: 1,
      },
    ],
    round: 0,
    maxRounds: 4,
    graceUsed: false,
    abort: new AbortController(),
    permissionMode: 'default',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compactGeneration: 0,
    funding: 'byok',
    cwd: TEST_DIR,
    model: 'dummy',
    readFiles: new Set(),
    ...over,
  }
}

function state(over: Partial<LoopState> = {}): LoopState {
  return {
    turn: turn(),
    tools: [echo(), gated()],
    provider: {
      id: 'fake',
      apiMode: 'openai_compat',
      profile: () => model(),
      async *stream() {
        yield { type: 'stop', reason: null }
      },
    },
    store: createMemoryStore(),
    compact: compact(),
    model: model(),
    askUser: async () => 'deny',
    lastHadToolUse: false,
    pendingText: '',
    pendingThinking: '',
    pendingToolCalls: [],
    pendingUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    streamAborted: false,
    assistantMessage: null,
    toolResults: [],
    compactFailures: 0,
    lastStopReason: null,
    fallbackUsed: false,
    modelAttempts: 0,
    outputEscalated: false,
    outputNudges: 0,
    schemaNudges: 0,
    emptyNudges: 0,
    thinkingNudges: 0,
    stopNudges: 0,
    verification: new Verification(),
    ...over,
  }
}

describe('buildAssistantMessage', () => {
  test('includes thinking, text, tool_use, and usage when present', () => {
    const msg = buildAssistantMessage(
      state({
        pendingThinking: 'think',
        pendingText: 'hello',
        pendingToolCalls: [{ id: 'c1', name: 'Echo', input: { n: 1 } }],
        pendingUsage: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0 },
      }),
    )
    expect(msg.role).toBe('assistant')
    expect(msg.blocks.map((b) => b.type)).toEqual(['thinking', 'text', 'tool_use'])
    expect(msg.usage).toEqual({ input: 3, output: 2, cacheRead: 1, cacheWrite: 0 })
  })

  test('omits usage when all counters are zero', () => {
    const msg = buildAssistantMessage(state({ pendingText: 'hi' }))
    expect(msg.usage).toBeUndefined()
  })
})

describe('assembleRequest', () => {
  test('drops isEnabled-false tools and uses turn.model', () => {
    const req = assembleRequest(state())
    expect(req.model).toBe('dummy')
    expect(req.tools.map((tool) => tool.name)).toEqual(['Echo'])
  })

  test('strips thinking when the model does not support it', () => {
    const asst: Extract<Message, { role: 'assistant' }> = {
      id: 'a1',
      role: 'assistant',
      blocks: [
        { type: 'thinking', text: 'secret' },
        { type: 'text', text: 'visible' },
      ],
      createdAt: 1,
    }
    const req = assembleRequest(state({ turn: turn({ messages: [asst] }) }))
    const out = req.messages.at(-1)
    expect(out?.role).toBe('assistant')
    if (out && out.role === 'assistant') {
      expect(out.blocks).toEqual([{ type: 'text', text: 'visible' }])
    }
  })

  test('grace round sends no tools', () => {
    const req = assembleRequest(state({ turn: turn({ graceUsed: true }) }))
    expect(req.tools).toEqual([])
  })

  test('uses reserve maxTokens until output is escalated', () => {
    const current = state()
    expect(assembleRequest(current).maxTokens).toBe(128)
    current.outputEscalated = true
    expect(assembleRequest(current).maxTokens).toBe(Math.min(64_000, 32_000 - 1_000))
  })

  test('keeps reserve when escalate would not grow maxTokens', () => {
    const current = state({
      model: model({ contextWindow: 2_000, reserveOutputTokens: 1_500 }),
      outputEscalated: true,
    })
    expect(assembleRequest(current).maxTokens).toBe(1_500)
  })

  test('keeps the initial tool ceiling and honors later skill restrictions', () => {
    const read = { ...echo(), name: 'Read' }
    const edit = { ...echo(), name: 'Edit' }
    const current = state({ tools: [read, edit, gated()] })
    const first = assembleRequest(current)
    expect(first.tools.map((tool) => tool.name)).toEqual(['Read', 'Edit'])
    expect(current.turn.frozenToolNames).toEqual(['Read', 'Edit'])
    current.turn.skillAllowedTools = ['Read']
    const second = assembleRequest(current)
    expect(second.tools.map((tool) => tool.name)).toEqual(['Read'])
  })

  test('ToolSearch select does not add a deferred MCP name to later assembleRequest tools', () => {
    const mcp = {
      ...echo(),
      name: 'mcp_ping',
      isEnabled() {
        return false
      },
    }
    const current = state({
      tools: [echo(), mcp],
      turn: turn({ unlockedToolNames: ['mcp_ping'] }),
    })
    const req = assembleRequest(current)
    expect(req.tools.map((tool) => tool.name)).toEqual(['Echo'])
    expect(req.tools.map((tool) => tool.name)).not.toContain('mcp_ping')
    current.turn.unlockedToolNames = ['mcp_ping', 'Echo']
    const again = assembleRequest(current)
    expect(again.tools.map((tool) => tool.name)).toEqual(['Echo'])
  })
})

describe('beginRound', () => {
  test('returns aborted when the turn signal is already aborted', async () => {
    const current = state()
    current.turn.abort.abort()
    const gen = beginRound(current)
    const next = await gen.next()
    expect(next.done).toBe(true)
    expect(next.value).toEqual({ action: 'return', end: { reason: 'aborted' } })
  })

  test('returns cancelled when the turn was aborted as cancel', async () => {
    const current = state()
    current.turn.cancelKind = 'cancel'
    current.turn.abort.abort()
    const gen = beginRound(current)
    const next = await gen.next()
    expect(next.done).toBe(true)
    expect(next.value).toEqual({ action: 'return', end: { reason: 'cancelled' } })
  })

  test('increments the round and emits round_start', async () => {
    const current = state()
    const gen = beginRound(current)
    const start = await gen.next()
    expect(start.value).toEqual({ type: 'round_start', round: 1, turnId: 't1' })
    const done = await gen.next()
    expect(done.done).toBe(true)
    expect(done.value).toEqual({ action: 'continue' })
    expect(current.turn.round).toBe(1)
  })
})

describe('persistAssistantOnce', () => {
  test('does not persist or leave an empty-blocks assistant', async () => {
    const current = state()
    await current.store.createSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 1,
      cwd: TEST_DIR,
      model: 'dummy',
      permissionMode: 'default',
      compactGeneration: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      funding: 'byok',
    })
    let persistCalls = 0
    const inner = current.store.persistAssistant.bind(current.store)
    current.store.persistAssistant = async (sessionId, message) => {
      persistCalls += 1
      return inner(sessionId, message)
    }
    const empty = buildAssistantMessage(current)
    current.turn.messages.push(empty)
    const end = await persistAssistantOnce(current, empty)
    expect(end).toBeUndefined()
    expect(persistCalls).toBe(0)
    expect(current.turn.messages.some((msg) => msg.id === empty.id)).toBe(false)
    const loaded = await current.store.loadSession('s1')
    expect(loaded.messages.some((msg) => msg.role === 'assistant')).toBe(false)
  })

  test('persists an assistant that has non-empty text', async () => {
    const current = state({ pendingText: 'hello' })
    await current.store.createSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 1,
      cwd: TEST_DIR,
      model: 'dummy',
      permissionMode: 'default',
      compactGeneration: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      funding: 'byok',
    })
    const asst = buildAssistantMessage(current)
    const end = await persistAssistantOnce(current, asst)
    expect(end).toBeUndefined()
    expect(current.turn.messages.some((msg) => msg.id === asst.id)).toBe(true)
    const loaded = await current.store.loadSession('s1')
    expect(loaded.messages.some((msg) => msg.id === asst.id)).toBe(true)
  })
})

describe('persistResultsWithRetry', () => {
  test('returns undefined on first success', async () => {
    const current = state()
    await current.store.createSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 1,
      cwd: TEST_DIR,
      model: 'dummy',
      permissionMode: 'default',
      compactGeneration: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      funding: 'byok',
    })
    const result = {
      id: 'tr1',
      role: 'tool' as const,
      toolUseId: 'c1',
      ok: true,
      blocks: [{ type: 'text' as const, text: 'ok' }],
      createdAt: 1,
    }
    expect(await persistResultsWithRetry(current, [result])).toBeUndefined()
  })

  test('retries incomplete then returns results_persist_failed', async () => {
    let calls = 0
    const store = createMemoryStore()
    const failing = {
      ...store,
      async persistToolResults() {
        calls += 1
        if (calls === 1) throw new PersistError('unknown', 'failed')
      },
    }
    const current = state({ store: failing })
    const result = {
      id: 'tr1',
      role: 'tool' as const,
      toolUseId: 'c1',
      ok: true,
      blocks: [{ type: 'text' as const, text: 'ok' }],
      createdAt: 1,
    }
    current.turn.messages = [result]
    const end = await persistResultsWithRetry(current, [result])
    expect(end?.reason).toBe('results_persist_failed')
    expect(calls).toBe(2)
    const stored = current.turn.messages[0]
    expect(stored && stored.role === 'tool' ? stored.ok : undefined).toBe(false)
  })

  test('deletePendingAsk throw after persist does not write incomplete', async () => {
    const store = createMemoryStore()
    await store.createSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 1,
      cwd: TEST_DIR,
      model: 'dummy',
      permissionMode: 'default',
      compactGeneration: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      funding: 'byok',
    })
    await store.persistUser('s1', {
      id: 'u1',
      role: 'user',
      blocks: [{ type: 'text', text: 'go' }],
      createdAt: 1,
    })
    await store.persistToolCalls('s1', {
      id: 'a1',
      role: 'assistant',
      blocks: [{ type: 'tool_use', id: 'c1', name: 'Echo', input: {} }],
      createdAt: 2,
    })
    await store.upsertPendingAsk({
      callId: 'c1',
      sessionId: 's1',
      kind: 'leftover',
      tool: 'Echo',
      message: 'Echo?',
      input: {},
      createdAt: 3,
    })
    store.deletePendingAsk = async () => {
      throw new Error('delete boom')
    }
    const current = state({ store })
    const result = {
      id: 'tr1',
      role: 'tool' as const,
      toolUseId: 'c1',
      ok: true,
      blocks: [{ type: 'text' as const, text: 'ok' }],
      createdAt: 4,
    }
    current.turn.messages = [result]
    await expect(persistResultsWithRetry(current, [result])).rejects.toThrow('delete boom')
    expect(current.turn.messages[0]).toBe(result)
    const loaded = await store.loadSession('s1')
    const tools = loaded.messages.filter((msg) => msg.role === 'tool')
    expect(tools).toHaveLength(1)
    expect(tools[0]?.id).toBe('tr1')
    expect(tools[0] && tools[0].role === 'tool' ? tools[0].ok : undefined).toBe(true)
    expect(await store.listPendingAsks('s1')).toHaveLength(1)
  })
})

describe('the time limit of a parallel batch', () => {
  const batch = (tool: Tool) => state({
    tools: [tool],
    pendingToolCalls: [{ id: 'c1', name: 'Echo', input: {} }, { id: 'c2', name: 'Echo', input: {} }],
    lastHadToolUse: true,
  })

  test('its timer is cleared when the batch is done', async () => {
    const open = new Set<unknown>()
    const realSet = globalThis.setTimeout
    const realClear = globalThis.clearTimeout
    const set = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      const timer = realSet(run, ms)
      if (ms === 300_000) open.add(timer)
      return timer
    }) as typeof setTimeout)
    const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((timer?: ReturnType<typeof setTimeout>) => {
      open.delete(timer)
      realClear(timer)
    }) as typeof clearTimeout)
    try {
      let during = 0
      await drainToolRound(batch({ ...echo(), async execute() { during = open.size; return 'ok' } }))
      expect(during).toBe(1)
      expect(open.size).toBe(0)
    } finally {
      for (const timer of open) realClear(timer as ReturnType<typeof setTimeout>)
      set.mockRestore()
      clear.mockRestore()
    }
  })

  test('an abort of the turn still reaches the tools', async () => {
    const current: LoopState = batch({
      ...echo(),
      async execute(_input, ctx) {
        current.turn.abort.abort()
        ctx.signal.throwIfAborted()
        return 'ran on'
      },
    })
    await drainToolRound(current)
    expect(current.toolResults.map((row) => row.ok)).toEqual([false, false])
    expect(JSON.stringify(current.toolResults)).not.toContain('ran on')
  })
})

describe('runToolRound live drain', () => {
  test('does not hang when PreToolUse throws', async () => {
    const store = createMemoryStore()
    await store.createSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 1,
      cwd: TEST_DIR,
      model: 'dummy',
      permissionMode: 'default',
      compactGeneration: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      funding: 'byok',
    })
    const current = state({
      store,
      pendingToolCalls: [{ id: 'c1', name: 'Echo', input: {} }],
      assistantMessage: {
        id: 'a1',
        role: 'assistant',
        blocks: [{ type: 'tool_use', id: 'c1', name: 'Echo', input: {} }],
        createdAt: 1,
      },
      lifecycle: {
        async run(event) {
          if (event === 'PreToolUse') throw new Error('pre boom')
        },
      },
    })
    const gen = runToolRound(current)
    const drained = (async () => {
      while (true) {
        const next = await gen.next()
        if (next.done) return next.value
      }
    })()
    const hung = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('hung')), 1000)
    })
    await expect(Promise.race([drained, hung])).rejects.toThrow('pre boom')
  })
})

describe('TodoWrite executeOneCall', () => {
  const previous: TodoItem[] = [{ id: 'old', text: 'keep', status: 'pending' }]
  const nextItems = [{ text: 'ship', status: 'done' as const }]

  test('does not apply session todos when updateSessionTodos rejects', async () => {
    const root = fixtureRoot()
    const inner = createMemoryStore()
    const session = sessionRecord(root, { todos: previous })
    await inner.createSession(session)
    const store = {
      ...inner,
      async updateSessionTodos() {
        throw new Error('upsert rejected')
      },
    }
    const current = state({
      store,
      tools: [todoWriteTool],
      session,
      todos: previous,
      turn: turn({ cwd: root }),
      pendingToolCalls: [{ id: 'td', name: 'TodoWrite', input: { items: nextItems } }],
    })
    const { events } = await drainToolRound(current)
    const row = current.toolResults[0]
    expect(row?.ok).toBe(false)
    expect(toolResultText(row).startsWith('TodoWrite failed:')).toBe(true)
    const resultEvent = events.find((event) => event.type === 'tool_result')
    expect(resultEvent?.type === 'tool_result' ? resultEvent.result.ok : undefined).toBe(false)
    expect(current.todos).toEqual(previous)
    expect(current.session?.todos).toEqual(previous)
    expect((await inner.loadSession('s1')).session.todos).toEqual(previous)
    expect(existsSync(todoJsonPath(root))).toBe(false)
  })

  test('successful TodoWrite writes store, applies RAM todos, and projects cwd file', async () => {
    const root = fixtureRoot()
    const store = createMemoryStore()
    const session = sessionRecord(root, { todos: previous })
    await store.createSession(session)
    const current = state({
      store,
      tools: [todoWriteTool],
      session,
      todos: previous,
      turn: turn({ cwd: root }),
      pendingToolCalls: [{ id: 'td', name: 'TodoWrite', input: { items: nextItems } }],
    })
    const { events } = await drainToolRound(current)
    const row = current.toolResults[0]
    expect(row?.ok).toBe(true)
    expect(toolResultText(row).toLowerCase()).not.toMatch(/fail|error|deny/)
    const resultEvent = events.find((event) => event.type === 'tool_result')
    expect(resultEvent?.type === 'tool_result' ? resultEvent.result.ok : undefined).toBe(true)
    expect(current.todos?.map((item) => item.text)).toEqual(['ship'])
    expect(current.session?.todos?.map((item) => item.text)).toEqual(['ship'])
    expect((await store.loadSession('s1')).session.todos?.map((item) => item.text)).toEqual([
      'ship',
    ])
    const path = todoJsonPath(root)
    expect(existsSync(path)).toBe(true)
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Array<{ text: string; status: string }>
    expect(raw.map((item) => item.text)).toEqual(['ship'])
    expect(raw[0]?.status).toBe('done')
  })
})
