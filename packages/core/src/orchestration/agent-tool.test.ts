import { Verification } from '../loop/verification'
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../session/memory-store'
import { resumeSession } from '../session/resume'
import { createSessionEngine } from '../loop/session-engine'
import { INCOMPLETE_TEXT } from '../loop/pairing'
import { PersistError } from '../types'
import { decidePermission } from '../permissions/pipeline'
import { createModelResolver, type ModelResolver } from '../model/resolve'
import type { ResolvedConfig } from '../config'
import type {
  CompactPolicy,
  Message,
  ModelProfile,
  Provider,
  ProviderChunk,
  ProviderRequest,
  SessionEngineOptions,
  SessionRecord,
  SessionStore,
  StreamEvent,
  SystemPart,
  TokenUsage,
  Tool,
  ToolContext,
  Turn,
} from '../types'
import { createPlanModeTools } from '../tools/plan-mode'
import { editTool } from '../tools/edit'
import { readTool } from '../tools/read'
import { setChildOutput } from '../tools/set-output'
import { skillTool } from '../tools/skill'
import { createAgentTool, MAX_PARALLEL_CHILDREN, type AgentActivityEvent } from './agent-tool'
import { taskSteerTool } from '../tools/task'
import { createTaskRegistry } from '../tasks/registry'
import { drainAgentMail } from '../tasks/mailbox'
import { createFileHistory } from '../session/file-history'
import { writeTool } from '../tools/write'
import * as catalogModule from '../agent/catalog'
import * as engineModule from '../loop/session-engine'
import { generalAgent } from '../agent/general'
import {
  GIT_WORKTREE_TEST_TIMEOUT_MS,
  initWorktreeTestRepo,
  worktreeTestCommitArgs,
} from '../tools/worktree.test-helper'

const TEST_DIR = mkdtempSync(join(tmpdir(), 'raven-test-cwd-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

const RESULT_BOUND = 32_000
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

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
    id: 'sess_parent',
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

function makeTurn(session: SessionRecord, over: Partial<Turn> = {}): Turn {
  const turn: Turn = {
    id: 'turn_parent',
    sessionId: session.id,
    messages: [
      {
        id: 'u_parent',
        role: 'user',
        blocks: [{ type: 'text', text: 'PARENT_SECRET do not leak' }],
        createdAt: 1,
      },
    ],
    round: 1,
    maxRounds: 80,
    graceUsed: false,
    abort: new AbortController(),
    permissionMode: session.permissionMode,
    usage: { ...session.usage },
    compactGeneration: session.compactGeneration,
    funding: session.funding,
    cwd: session.cwd,
    model: session.model,
    readFiles: new Set(),
  }
  if (session.prePlanMode !== undefined) turn.prePlanMode = session.prePlanMode
  return { ...turn, ...over }
}

function makeCtx(turn: Turn, extra?: Partial<ToolContext>): ToolContext {
  return { turn, signal: turn.abort.signal, onProgress() {}, ...extra }
}

type StreamScript =
  | ProviderChunk[]
  | ((
      req: ProviderRequest,
      signal: AbortSignal,
    ) => AsyncIterable<ProviderChunk>)

function createFakeProvider(scripts: StreamScript[]): Provider & {
  requests: ProviderRequest[]
  streamCount: number
} {
  const requests: ProviderRequest[] = []
  const queue = [...scripts]
  const provider = {
    id: 'fake',
    apiMode: 'openai_compat' as const,
    requests,
    streamCount: 0,
    profile(model: string) {
      return defaultModel(model)
    },
    async *stream(req: ProviderRequest, signal: AbortSignal) {
      provider.streamCount += 1
      requests.push(req)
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
  return provider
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

function stubTool(name: string): Tool {
  return {
    name,
    description: `${name} stub`,
    inputSchema: { type: 'object' },
    parse() {
      return { ok: true, value: {} }
    },
    isConcurrencySafe() {
      return name !== 'Agent' && name !== 'Edit' && name !== 'Write' && name !== 'Bash'
    },
    isReadOnly() {
      return name !== 'Agent' && name !== 'Edit' && name !== 'Write' && name !== 'Bash'
    },
    interruptBehavior() {
      return name === 'Agent' ? 'cancel' : 'block'
    },
    async checkPermissions() {
      return { behavior: 'allow', reason: 'mode' }
    },
    async execute() {
      return name
    },
  }
}

function parentPool(extras: Tool[] = []): Tool[] {
  return [
    stubTool('Read'),
    stubTool('Grep'),
    stubTool('Glob'),
    stubTool('Edit'),
    stubTool('Write'),
    stubTool('Bash'),
    stubTool('Skill'),
    stubTool('Agent'),
    stubTool('EnterPlanMode'),
    stubTool('ExitPlanMode'),
    ...extras,
  ]
}

function testConfig(model: string, extra: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return { model, provider: 'anthropic', env: {}, ...extra } as unknown as ResolvedConfig
}

async function askUser() {
  return 'deny' as const
}

function createTestAgent(
  over: {
    store?: SessionStore
    provider?: Provider
    tools?: Tool[]
    model?: ModelProfile
    childMaxRounds?: number
    maxAgentDepth?: number
    system?: SystemPart[]
    specialistModel?: string
    modelResolver?: ModelResolver
    askUser?: SessionEngineOptions['askUser']
    onAgentActivity?: (event: AgentActivityEvent) => void
  } = {},
) {
  const store = over.store ?? createMemoryStore()
  const provider = over.provider ?? createFakeProvider([textThenStop('child done')])
  const compact = defaultCompact()
  const opts: Parameters<typeof createAgentTool>[0] = {
    store,
    provider,
    tools: over.tools ?? parentPool(),
    compact,
    model: over.model ?? defaultModel(),
    askUser: over.askUser ?? askUser,
  }
  if (over.specialistModel !== undefined) opts.specialistModel = over.specialistModel
  if (over.modelResolver !== undefined) opts.modelResolver = over.modelResolver
  if (over.childMaxRounds !== undefined) opts.childMaxRounds = over.childMaxRounds
  if (over.maxAgentDepth !== undefined) opts.maxAgentDepth = over.maxAgentDepth
  if (over.system !== undefined) opts.system = over.system
  if (over.onAgentActivity !== undefined) opts.onAgentActivity = over.onAgentActivity
  return { store, provider, tool: createAgentTool(opts) }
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

describe('createAgentTool', () => {
  test('name, flags, permissions, and input schema', async () => {
    const { tool } = createTestAgent()
    const session = makeSession()
    const ctx = makeCtx(makeTurn(session))

    expect(tool.name).toBe('Agent')
    expect(tool.isConcurrencySafe({ prompt: 'x' })).toBe(false)
    expect(tool.isReadOnly({ prompt: 'x' })).toBe(false)
    expect(tool.interruptBehavior?.()).toBe('cancel')
    const decision = await tool.checkPermissions({ prompt: 'x' }, ctx)
    expect(decision.behavior).toBe('ask')
    if (decision.behavior === 'ask') {
      expect(decision.message.length).toBeGreaterThan(0)
      expect(decision.saveAs).toBe('session')
    }

    const leftover = await decidePermission({
      name: 'Agent',
      input: { prompt: 'x' },
      tool,
      ctx,
      mode: 'default',
      rules: { session: [], user: [], project: [] },
    })
    expect(leftover.behavior).toBe('ask')
    if (leftover.behavior === 'ask') {
      expect(leftover.message.length).toBeGreaterThan(0)
      expect(leftover.saveAs).toBe('session')
    }

    const denied = await decidePermission({
      name: 'Agent',
      input: { prompt: 'x' },
      tool,
      ctx,
      mode: 'dontAsk',
      rules: { session: [], user: [], project: [] },
    })
    expect(denied.behavior).toBe('deny')
    if (denied.behavior === 'deny') expect(denied.reason).toBe('mode')

    const parsed = tool.parse({ prompt: 'do work', context: 'extra', description: 'desc' })
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.value).toEqual({
        prompt: 'do work',
        context: 'extra',
        description: 'desc',
      })
    }

    const missing = tool.parse({})
    expect(missing.ok).toBe(false)

    const withModel = tool.parse({ prompt: 'x', model: 'other' })
    expect(withModel.ok).toBe(false)

    const withSubagent = tool.parse({ prompt: 'x', subagent: 'file-finder' })
    expect(withSubagent.ok).toBe(true)
    if (withSubagent.ok) expect(withSubagent.value.subagent).toBe('file-finder')

    const withIsolation = tool.parse({ prompt: 'x', isolation: 'worktree' })
    expect(withIsolation.ok).toBe(true)
    if (withIsolation.ok) expect(withIsolation.value.isolation).toBe('worktree')

    const withCommand = tool.parse({ prompt: 'x', command: 'ls -la' })
    expect(withCommand.ok).toBe(true)
    if (withCommand.ok) expect(withCommand.value.command).toBe('ls -la')

    const badIsolation = tool.parse({ prompt: 'x', isolation: 'remote' })
    expect(badIsolation.ok).toBe(false)

    const withAgents = tool.parse({
      prompt: 'ignored',
      agents: [
        { prompt: 'one', subagent: 'general' },
        { prompt: 'two', isolation: 'none', context: 'ctx', description: 'd' },
      ],
    })
    expect(withAgents.ok).toBe(true)
    if (withAgents.ok) {
      expect(withAgents.value.agents).toEqual([
        { prompt: 'one', subagent: 'general' },
        { prompt: 'two', isolation: 'none', context: 'ctx', description: 'd' },
      ])
    }

    const agentsMissingPrompt = tool.parse({ prompt: 'x', agents: [{ subagent: 'general' }] })
    expect(agentsMissingPrompt.ok).toBe(false)

    const agentsExtraField = tool.parse({
      prompt: 'x',
      agents: [{ prompt: 'y', model: 'other' }],
    })
    expect(agentsExtraField.ok).toBe(false)
  })

  test('child history starts empty; parent messages are not in the child request', async () => {
    const provider = createFakeProvider([textThenStop('isolated')])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    await store.persistUser(session.id, {
      id: 'u_parent',
      role: 'user',
      blocks: [{ type: 'text', text: 'PARENT_SECRET do not leak' }],
      createdAt: 1,
    })
    const { tool } = createTestAgent({ store, provider })
    const turn = makeTurn(session)
    const result = await tool.execute({ prompt: 'child goal', context: 'ctx-note' }, makeCtx(turn))

    expect(result).toBe('isolated')
    expect(provider.streamCount).toBe(1)
    const req = provider.requests[0]
    expect(req).toBeDefined()
    const texts = (req?.messages ?? []).flatMap((msg) =>
      msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool'
        ? msg.blocks.map((block) => ('text' in block ? block.text : ''))
        : [],
    )
    expect(texts.some((text) => text.includes('PARENT_SECRET'))).toBe(false)
    expect(texts.some((text) => text.includes('child goal'))).toBe(true)
    expect(req?.messages).toHaveLength(1)
    expect(req?.messages[0]?.role).toBe('user')
  })

  test('child readFiles is empty so Edit without Read fails', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-'))
    tempDirs.push(cwd)
    const filePath = join(cwd, 'note.txt')
    writeFileSync(filePath, 'hello')

    const store = createMemoryStore()
    const session = makeSession({ cwd, permissionMode: 'acceptEdits' })
    await store.createSession(session)
    const provider = createFakeProvider([
      toolThenStop('e1', 'Edit', {
        path: 'note.txt',
        old_string: 'hello',
        new_string: 'world',
      }),
      textThenStop('edit attempted'),
    ])
    const { tool } = createTestAgent({
      store,
      provider,
      tools: [readTool, editTool, stubTool('Agent'), stubTool('EnterPlanMode'), stubTool('ExitPlanMode')],
    })
    const turn = makeTurn(session, { readFiles: new Set([filePath]), cwd })
    const result = await tool.execute({ prompt: 'rewrite the note' }, makeCtx(turn))

    expect(result).toBe('edit attempted')
    expect(readFileSync(filePath, 'utf8')).toBe('hello')

    const children = await store.listSessions({ parentSessionId: session.id })
    expect(children).toHaveLength(1)
    const childId = children[0]?.id
    expect(childId).toBeDefined()
    const loaded = await store.loadSession(childId!)
    const editResult = loaded.messages.find(
      (msg): msg is Extract<Message, { role: 'tool' }> =>
        msg.role === 'tool' && msg.toolUseId === 'e1',
    )
    expect(editResult?.ok).toBe(false)
    expect(editResult?.blocks[0]?.text).toContain('must be Read first')
  })

  test('isolation=none child Write snapshots land on the parent fileHistory', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-hist-'))
    tempDirs.push(cwd)
    const store = createMemoryStore()
    const session = makeSession({ cwd, permissionMode: 'acceptEdits' })
    await store.createSession(session)
    const provider = createFakeProvider([
      toolThenStop('w1', 'Write', { path: 'out.txt', content: 'from-child' }),
      textThenStop('wrote'),
    ])
    const { tool } = createTestAgent({
      store,
      provider,
      tools: [writeTool, stubTool('Read'), stubTool('Skill')],
    })
    const history = createFileHistory(session.id, cwd)
    history.beginTurn()
    const turn = makeTurn(session, { cwd })
    const sharedVerification = new Verification()
    const result = await tool.execute(
      { prompt: 'write the file' },
      { ...makeCtx(turn, { fileHistory: history }), sharedVerification },
    )
    expect(sharedVerification.reason()).toBe('completed_unverified')
    expect(result).toBe('wrote')
    expect(readFileSync(join(cwd, 'out.txt'), 'utf8')).toBe('from-child')
    expect(history.turnWriteCount()).toBe(1)
    history.endTurn()
  })

  test('child tools list has no Agent or plan tools', async () => {
    const provider = createFakeProvider([textThenStop('ok')])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const { tool } = createTestAgent({ store, provider })
    await tool.execute({ prompt: 'list tools' }, makeCtx(makeTurn(session)))

    const names = provider.requests[0]?.tools.map((entry) => entry.name) ?? []
    expect(names).not.toContain('Agent')
    expect(names).not.toContain('EnterPlanMode')
    expect(names).not.toContain('ExitPlanMode')
    expect(names).not.toContain('TaskSteer')
    expect(names).toEqual(['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash', 'Skill'])
  })

  test('child.model equals parent.model; included funding stays parent.model', async () => {
    const byokProvider = createFakeProvider([textThenStop('byok')])
    const byokStore = createMemoryStore()
    const byokSession = makeSession({ model: 'parent-model', funding: 'byok' })
    await byokStore.createSession(byokSession)
    const byok = createTestAgent({
      store: byokStore,
      provider: byokProvider,
      model: defaultModel('parent-model'),
    })
    await byok.tool.execute(
      { prompt: 'byok child' },
      makeCtx(makeTurn(byokSession, { model: 'parent-model' })),
    )
    expect(byokProvider.requests[0]?.model).toBe('parent-model')
    const byokChild = (await byokStore.listSessions({ parentSessionId: byokSession.id }))[0]
    expect(byokChild?.model).toBe('parent-model')

    const includedProvider = createFakeProvider([textThenStop('included')])
    const includedStore = createMemoryStore()
    const includedSession = makeSession({
      id: 'sess_included',
      model: 'parent-model',
      funding: 'included',
    })
    await includedStore.createSession(includedSession)
    const included = createTestAgent({
      store: includedStore,
      provider: includedProvider,
      model: defaultModel('parent-model'),
    })
    await included.tool.execute(
      { prompt: 'included child' },
      makeCtx(makeTurn(includedSession, { model: 'parent-model', funding: 'included' })),
    )
    expect(includedProvider.requests[0]?.model).toBe('parent-model')
    const includedChild = (
      await includedStore.listSessions({ parentSessionId: includedSession.id })
    )[0]
    expect(includedChild?.model).toBe('parent-model')
    expect(includedChild?.funding).toBe('included')
  })

  test('result is truncated at 32k', async () => {
    const long = 'x'.repeat(RESULT_BOUND + 50)
    const provider = createFakeProvider([textThenStop(long)])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute({ prompt: 'ramble' }, makeCtx(makeTurn(session)))
    expect(result.length).toBe(RESULT_BOUND)
    expect(result).toBe(long.slice(0, RESULT_BOUND))
  })

  test('parentSessionId is set; child is listable and not merged into parent', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    await store.persistUser(session.id, {
      id: 'u_parent',
      role: 'user',
      blocks: [{ type: 'text', text: 'PARENT_SECRET do not leak' }],
      createdAt: 1,
    })
    const provider = createFakeProvider([
      toolThenStop('r1', 'Read', { path: 'unused.txt' }),
      textThenStop('CHILD_ONLY_TEXT'),
    ])
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute({ prompt: 'inspect' }, makeCtx(makeTurn(session)))
    expect(result).toBe('CHILD_ONLY_TEXT')

    const children = await store.listSessions({ parentSessionId: session.id })
    expect(children).toHaveLength(1)
    expect(children[0]?.parentSessionId).toBe(session.id)
    expect(children[0]?.cwd).toBe(session.cwd)
    expect(children[0]?.compactGeneration).toBe(0)

    const parentLoaded = await store.loadSession(session.id)
    const parentTexts = parentLoaded.messages.flatMap((msg) =>
      msg.blocks.map((block) => ('text' in block ? block.text : '')),
    )
    expect(parentTexts.some((text) => text.includes('CHILD_ONLY_TEXT'))).toBe(false)
    expect(
      parentLoaded.messages.some(
        (msg) =>
          msg.role === 'assistant' &&
          msg.blocks.some((block) => block.type === 'tool_use' && block.id === 'r1'),
      ),
    ).toBe(false)

    const childLoaded = await store.loadSession(children[0]!.id)
    expect(
      childLoaded.messages.some(
        (msg) =>
          msg.role === 'assistant' &&
          msg.blocks.some((block) => block.type === 'tool_use' && block.id === 'r1'),
      ),
    ).toBe(true)
  })

  test('abort parent during child returns aborted/incomplete and does not respawn', async () => {
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_abort_child' })
    await store.createSession(session)

    let childStarted!: () => void
    const childGate = new Promise<void>((resolve) => {
      childStarted = resolve
    })
    const provider = createFakeProvider([
      toolThenStop('agent_1', 'Agent', { prompt: 'subtask' }),
      async function* (_req, signal) {
        childStarted()
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve()
            return
          }
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    ])

    const base = createTestAgent({ store, provider, tools: parentPool() })
    let executeCount = 0
    const orig = base.tool.execute.bind(base.tool)
    base.tool.execute = async (input, ctx) => {
      executeCount += 1
      return orig(input, ctx)
    }

    const engine = await createSessionEngine({
      session,
      provider,
      store,
      tools: [base.tool],
      compact: defaultCompact(),
      model: defaultModel(),
      maxRounds: 8,
      askUser: async () => 'allow',
    })

    const gen = engine.submitMessage('delegate')
    const drained = collect(gen)
    await childGate
    engine.abort()
    const { result } = await drained

    expect(result).toEqual({ reason: 'aborted' })
    expect(executeCount).toBe(1)

    const loaded = await store.loadSession(session.id)
    const agentResult = loaded.messages.find(
      (msg): msg is Extract<Message, { role: 'tool' }> =>
        msg.role === 'tool' && msg.toolUseId === 'agent_1',
    )
    const text = agentResult?.blocks[0]?.text ?? ''
    expect(/aborted|incomplete/i.test(text)).toBe(true)

    const children = await store.listSessions({ parentSessionId: session.id })
    expect(children.length).toBeGreaterThanOrEqual(1)

    const resumeProvider = createFakeProvider([textThenStop('resumed parent')])
    const resumeEngine = await createSessionEngine({
      session: loaded.session,
      messages: loaded.messages,
      provider: resumeProvider,
      store,
      tools: [base.tool],
      compact: defaultCompact(),
      model: defaultModel(),
      maxRounds: 8,
      askUser,
    })
    const resume = await collect(resumeEngine.submitMessage('continue'))
    expect(resume.result).toEqual({ reason: 'completed' })
    expect(executeCount).toBe(1)
    expect(resumeProvider.streamCount).toBe(1)
  })

  test('child leftover-ask permission_ask includes childSessionId', async () => {
    const seen: Array<string | undefined> = []
    const parentAsk: SessionEngineOptions['askUser'] = async (event) => {
      seen.push(event.childSessionId)
      return 'deny'
    }
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_child_ask' })
    await store.createSession(session)
    const bash: Tool = {
      ...stubTool('Bash'),
      async checkPermissions() {
        return { behavior: 'ask', message: 'child bash?' }
      },
    }
    const provider = createFakeProvider([
      toolThenStop('bash_1', 'Bash', { command: 'ls' }),
      textThenStop('child denied'),
    ])
    const { tool } = createTestAgent({
      store,
      provider,
      tools: parentPool().map((item) => (item.name === 'Bash' ? bash : item)),
      askUser: parentAsk,
    })
    await tool.execute({ prompt: 'run ls' }, makeCtx(makeTurn(session)))
    const childSession = (await store.listSessions({ parentSessionId: session.id }))[0]
    expect(childSession).toBeDefined()
    expect(seen[0]).toBeTruthy()
    expect(seen[0]).toBe(childSession!.id)

    const childLoaded = await store.loadSession(childSession!.id)
    const childResult = childLoaded.messages.find(
      (msg): msg is Extract<Message, { role: 'tool' }> =>
        msg.role === 'tool' && msg.toolUseId === 'bash_1',
    )
    expect(childResult?.ok).toBe(false)
    expect(childResult?.blocks[0]?.text).toContain('permission_denied')
    const parentLoaded = await store.loadSession(session.id)
    expect(
      parentLoaded.messages.some(
        (msg) => msg.role === 'tool' && msg.toolUseId === 'bash_1',
      ),
    ).toBe(false)
  })

  test('resume parent with unpaired Agent tool_use does not call execute again', async () => {
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_orphan_agent' })
    await store.createSession(session)
    await store.persistUser(session.id, {
      id: 'u_orphan',
      role: 'user',
      blocks: [{ type: 'text', text: 'please delegate' }],
      createdAt: 1,
    })
    await store.persistToolCalls(session.id, {
      id: 'a_orphan',
      role: 'assistant',
      blocks: [
        { type: 'tool_use', id: 'call_orphan', name: 'Agent', input: { prompt: 'sub' } },
      ],
      createdAt: 2,
    })

    const loaded = await store.loadSession(session.id)
    const incomplete = loaded.messages.find(
      (msg): msg is Extract<Message, { role: 'tool' }> =>
        msg.role === 'tool' && msg.toolUseId === 'call_orphan',
    )
    expect(incomplete).toBeDefined()
    expect(incomplete?.ok).toBe(false)
    expect(incomplete?.blocks[0]?.text).toBe(INCOMPLETE_TEXT)

    const provider = createFakeProvider([textThenStop('continuing')])
    const { tool } = createTestAgent({ store, provider })
    let executeCount = 0
    const orig = tool.execute.bind(tool)
    tool.execute = async (input, ctx) => {
      executeCount += 1
      return orig(input, ctx)
    }

    const engine = await createSessionEngine({
      session: loaded.session,
      messages: loaded.messages,
      provider,
      store,
      tools: [tool],
      compact: defaultCompact(),
      model: defaultModel(),
      maxRounds: 8,
      askUser,
    })
    const { result } = await collect(engine.submitMessage('continue'))
    expect(result).toEqual({ reason: 'completed' })
    expect(executeCount).toBe(0)
    expect(provider.streamCount).toBe(1)
  })

  test('child inherits plan permissionMode', async () => {
    const store = createMemoryStore()
    const session = makeSession({ permissionMode: 'plan', prePlanMode: 'acceptEdits' })
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('planning')])
    const plan = createPlanModeTools(store)
    const { tool } = createTestAgent({
      store,
      provider,
      tools: [...parentPool(), plan.enter, plan.exit],
    })
    const turn = makeTurn(session, { permissionMode: 'plan', prePlanMode: 'acceptEdits' })
    await tool.execute({ prompt: 'explore' }, makeCtx(turn))

    const child = (await store.listSessions({ parentSessionId: session.id }))[0]
    expect(child?.permissionMode).toBe('plan')
    expect(child?.prePlanMode).toBe('acceptEdits')
  })

  test('file-finder child tools are Read, Grep, Glob only', async () => {
    const provider = createFakeProvider([textThenStop('found')])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const { tool } = createTestAgent({ store, provider })
    await tool.execute(
      { prompt: 'find ts files', subagent: 'file-finder' },
      makeCtx(makeTurn(session)),
    )

    const names = provider.requests[0]?.tools.map((entry) => entry.name) ?? []
    expect(names).toEqual(['Read', 'Grep', 'Glob'])
    expect(names).not.toContain('Agent')
    expect(names).not.toContain('EnterPlanMode')
    expect(names).not.toContain('ExitPlanMode')
    expect(names).not.toContain('Bash')
    expect(names).not.toContain('Edit')
  })

  test('command-runner child tools are Read and Bash only', async () => {
    const provider = createFakeProvider([textThenStop('ran')])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const { tool } = createTestAgent({ store, provider })
    await tool.execute(
      { prompt: 'run tests', subagent: 'command-runner' },
      makeCtx(makeTurn(session)),
    )

    const names = provider.requests[0]?.tools.map((entry) => entry.name) ?? []
    expect(names).toEqual(['Read', 'Bash'])
    expect(names).not.toContain('Agent')
    expect(names).not.toContain('EnterPlanMode')
    expect(names).not.toContain('ExitPlanMode')
    expect(names).not.toContain('Grep')
    expect(names).not.toContain('Edit')
  })

  test('explicit general subagent matches the default tool list', async () => {
    const provider = createFakeProvider([textThenStop('ok')])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const { tool } = createTestAgent({ store, provider })
    await tool.execute(
      { prompt: 'list tools', subagent: 'general' },
      makeCtx(makeTurn(session)),
    )

    const names = provider.requests[0]?.tools.map((entry) => entry.name) ?? []
    expect(names).toEqual(['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash', 'Skill'])
  })

  test('unknown subagent returns an error and does not spawn', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('should not run')])
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute(
      { prompt: 'find files', subagent: 'nope' },
      makeCtx(makeTurn(session)),
    )

    expect(result).toMatch(/unknown subagent|not spawnable/i)
    expect(provider.streamCount).toBe(0)
    const children = await store.listSessions({ parentSessionId: session.id })
    expect(children).toHaveLength(0)
  })

  test('BYOK specialistModel pins file-finder request model on the resolved provider', async () => {
    const provider = createFakeProvider([textThenStop('parent should not run')])
    const resolved = createFakeProvider([textThenStop('found')])
    const store = createMemoryStore()
    const session = makeSession({
      id: 'sess_specialist_byok',
      model: 'parent-model',
      funding: 'byok',
    })
    await store.createSession(session)
    const made: string[] = []
    const { tool } = createTestAgent({
      store,
      provider,
      model: defaultModel('parent-model'),
      specialistModel: 'ollama/qwen',
      modelResolver: createModelResolver({
        config: testConfig('parent-model'),
        funding: 'byok',
        liveProvider: provider,
        liveModel: 'parent-model',
        createProvider: (kind, id) => {
          made.push(`${kind}:${id}`)
          return resolved
        },
      }),
    })
    await tool.execute(
      { prompt: 'find', subagent: 'file-finder' },
      makeCtx(makeTurn(session, { model: 'parent-model', funding: 'byok' })),
    )

    expect(made).toEqual(['ollama:ollama/qwen'])
    expect(provider.streamCount).toBe(0)
    expect(resolved.requests[0]?.model).toBe('ollama/qwen')
    const child = (await store.listSessions({ parentSessionId: session.id }))[0]
    expect(child?.model).toBe('ollama/qwen')
    expect(child?.funding).toBe('byok')
  })

  test('resolver failure returns Agent failed and creates no child session', async () => {
    const provider = createFakeProvider([textThenStop('should not run')])
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_specialist_fail', model: 'parent-model', funding: 'byok' })
    await store.createSession(session)
    const { tool } = createTestAgent({
      store,
      provider,
      model: defaultModel('parent-model'),
      specialistModel: 'ollama/qwen',
      modelResolver: createModelResolver({
        config: testConfig('parent-model'),
        funding: 'byok',
        liveProvider: provider,
        liveModel: 'parent-model',
        createProvider: () => {
          throw new Error('no ollama here')
        },
      }),
    })
    const result = await tool.execute(
      { prompt: 'find', subagent: 'file-finder' },
      makeCtx(makeTurn(session, { model: 'parent-model', funding: 'byok' })),
    )
    expect(result).toBe('Agent failed: no ollama here')
    expect(provider.streamCount).toBe(0)
    expect(await store.listSessions({ parentSessionId: session.id })).toHaveLength(0)
  })

  test('resolver profile applies even when the child reuses the live provider', async () => {
    const provider = createFakeProvider([textThenStop('ok')])
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_resolver_live', model: 'claude-sonnet-5', funding: 'byok' })
    await store.createSession(session)
    const { tool } = createTestAgent({
      store,
      provider,
      model: defaultModel('claude-sonnet-5'),
      modelResolver: createModelResolver({
        config: testConfig('claude-sonnet-5', { contextWindow: 200_000 }),
        funding: 'byok',
        liveProvider: provider,
        liveModel: 'claude-sonnet-5',
      }),
    })
    await tool.execute(
      { prompt: 'x' },
      makeCtx(makeTurn(session, { model: 'claude-sonnet-5', funding: 'byok' })),
    )
    expect(provider.requests[0]?.model).toBe('claude-sonnet-5')
    // parent test profile reserve is 3_200; resolver profile is the real one
    expect(provider.requests[0]?.maxTokens).toBe(20_000)
  })

  test('child engine uses the profile of the resolved child model', async () => {
    const provider = createFakeProvider([textThenStop('found')])
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_child_profile', model: 'parent-model', funding: 'byok' })
    await store.createSession(session)
    const { tool } = createTestAgent({
      store,
      provider,
      model: defaultModel('parent-model'),
      specialistModel: 'claude-haiku-4-5',
    })
    await tool.execute(
      { prompt: 'find', subagent: 'file-finder' },
      makeCtx(makeTurn(session, { model: 'parent-model', funding: 'byok' })),
    )
    expect(provider.requests[0]?.model).toBe('claude-haiku-4-5')
    // parent profile reserve is 3_200; haiku's real profile reserve is 20_000
    expect(provider.requests[0]?.maxTokens).toBe(20_000)
  })

  test('resolveProfile opt is used for the child model, parent profile kept when same id', async () => {
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_resolve_profile', model: 'parent-model', funding: 'byok' })
    await store.createSession(session)
    const seen: string[] = []
    const provider = createFakeProvider([textThenStop('a'), textThenStop('b')])
    const tool = createAgentTool({
      store,
      provider,
      tools: parentPool(),
      compact: defaultCompact(),
      specialistModel: 'child-model',
      model: defaultModel('parent-model'),
      askUser,
      resolveProfile(id) {
        seen.push(id)
        return { ...defaultModel(id), reserveOutputTokens: 777 }
      },
    })
    const turn = makeTurn(session, { model: 'parent-model', funding: 'byok' })
    await tool.execute({ prompt: 'x', subagent: 'file-finder' }, makeCtx(turn))
    expect(seen).toEqual(['child-model'])
    expect(provider.requests[0]?.maxTokens).toBe(777)
    const same = createAgentTool({
      store,
      provider,
      tools: parentPool(),
      compact: defaultCompact(),
      model: defaultModel('parent-model'),
      askUser,
      resolveProfile(id) {
        seen.push(id)
        return { ...defaultModel(id), reserveOutputTokens: 777 }
      },
    })
    await same.execute({ prompt: 'y' }, makeCtx(turn))
    expect(seen).toEqual(['child-model'])
    expect(provider.requests[1]?.maxTokens).toBe(3_200)
  })

  async function roundsUsed(
    subagent: string,
    childMaxRounds: number,
    cwd?: string,
  ): Promise<number> {
    const store = createMemoryStore()
    const session = makeSession({
      id: `sess_rounds_${subagent}_${childMaxRounds}`,
      ...(cwd !== undefined ? { cwd } : {}),
    })
    await store.createSession(session)
    let n = 0
    const provider = createFakeProvider([])
    provider.stream = async function* (req: ProviderRequest) {
      provider.requests.push(req)
      provider.streamCount += 1
      n += 1
      yield { type: 'tool_call' as const, id: `c${n}`, name: 'Read', input: { n } }
      yield { type: 'stop' as const, reason: 'tool_use' as const }
    }
    const read = stubTool('Read')
    read.parse = (input) => ({ ok: true, value: input })
    const tools = [read, ...parentPool().filter((candidate) => candidate.name !== read.name)]
    const { tool } = createTestAgent({ store, provider, childMaxRounds, tools })
    await tool.execute(
      { prompt: 'loop', subagent },
      makeCtx(makeTurn(session, cwd !== undefined ? { cwd } : {})),
    )
    return provider.streamCount
  }

  test('a disk agent without maxRounds frontmatter runs to the childMaxRounds ceiling', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-rounds-'))
    tempDirs.push(cwd)
    writeDiskAgent(cwd, 'looper', '')
    const used = await roundsUsed('looper', 20, cwd)
    expect(used).toBeGreaterThanOrEqual(20)
    expect(used).toBeLessThanOrEqual(21)
  })

  test('definition maxRounds is honored under a larger childMaxRounds ceiling', async () => {
    const used = await roundsUsed('command-runner', 30)
    expect(used).toBeLessThanOrEqual(3)
  })

  test('childMaxRounds caps a definition with a larger maxRounds', async () => {
    const used = await roundsUsed('general', 10)
    expect(used).toBeLessThanOrEqual(11)
    expect(used).toBeGreaterThanOrEqual(5)
  })

  test('included funding pins specialist child.model to parent.model', async () => {
    const provider = createFakeProvider([textThenStop('included')])
    const store = createMemoryStore()
    const session = makeSession({
      id: 'sess_specialist_included',
      model: 'parent-model',
      funding: 'included',
    })
    await store.createSession(session)
    const { tool } = createTestAgent({
      store,
      provider,
      model: defaultModel('parent-model'),
      specialistModel: 'ollama/qwen',
    })
    await tool.execute(
      { prompt: 'find', subagent: 'file-finder' },
      makeCtx(
        makeTurn(session, {
          model: 'parent-model',
          funding: 'included',
          specialistModel: 'ollama/qwen',
        }),
      ),
    )

    expect(provider.requests[0]?.model).toBe('parent-model')
    const child = (await store.listSessions({ parentSessionId: session.id }))[0]
    expect(child?.model).toBe('parent-model')
    expect(child?.funding).toBe('included')
  })

  test('persistUser failure on child does not call provider.stream', async () => {
    const store = createMemoryStore()
    const session = makeSession({ id: 'sess_child_persist' })
    await store.createSession(session)
    const orig = store.persistUser.bind(store)
    store.persistUser = async (sessionId, message) => {
      if (sessionId !== session.id) {
        throw new PersistError('readonly', 'cannot write child user')
      }
      return orig(sessionId, message)
    }
    const provider = createFakeProvider([textThenStop('should not run')])
    const { tool } = createTestAgent({ store, provider })

    await expect(
      tool.execute({ prompt: 'never start' }, makeCtx(makeTurn(session))),
    ).rejects.toBeInstanceOf(PersistError)
    expect(provider.streamCount).toBe(0)
  })

  test('isolation worktree stacks the child job on the parent shadow', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-stack-'))
    tempDirs.push(cwd)
    initWorktreeTestRepo(cwd)
    const initSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).stdout.trim()
    const parentPath = join(cwd, '.ravenclaw', 'worktrees', 'parent')
    mkdirSync(join(cwd, '.ravenclaw', 'worktrees'), { recursive: true })
    const added = spawnSync(
      'git',
      ['worktree', 'add', '-b', 'raven/parent', parentPath, initSha],
      { cwd, encoding: 'utf8' },
    )
    expect(added.status).toBe(0)
    writeFileSync(join(parentPath, 'parent.txt'), 'parent tip\n')
    expect(spawnSync('git', ['add', 'parent.txt'], { cwd: parentPath }).status).toBe(0)
    expect(spawnSync('git', worktreeTestCommitArgs('-m', 'parent tip'), { cwd: parentPath }).status).toBe(0)
    const shaP = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: parentPath,
      encoding: 'utf8',
    }).stdout.trim()

    const store = createMemoryStore()
    const session = makeSession({
      cwd: parentPath,
      job: {
        baseBranch: spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd,
          encoding: 'utf8',
        }).stdout.trim() || 'HEAD',
        shadowBranch: 'raven/parent',
        baseCommitSha: initSha,
        worktreePath: parentPath,
      },
    })
    await store.createSession(session)
    await store.persistUser(session.id, {
      id: 'u_parent',
      role: 'user',
      blocks: [{ type: 'text', text: 'PARENT_SECRET do not leak' }],
      createdAt: 1,
    })

    const provider = createFakeProvider([textThenStop('stacked-ok')])
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute(
      { prompt: 'stack on parent shadow', isolation: 'worktree' },
      makeCtx(makeTurn(session, { cwd: parentPath }), { store, session }),
    )
    expect(result.startsWith('stacked-ok')).toBe(true)

    const child = (await store.listSessions({ parentSessionId: session.id }))[0]
    expect(child?.job?.baseBranch).toBe('raven/parent')
    expect(child?.job?.shadowBranch.startsWith('raven/')).toBe(true)
    expect(child?.job?.baseCommitSha).toBe(shaP)
    expect(child?.job?.worktreePath.startsWith(join(parentPath, '.ravenclaw', 'worktrees') + '/')).toBe(
      true,
    )

    const loaded = await store.loadSession(child!.id)
    const texts = loaded.messages.flatMap((msg) =>
      msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool'
        ? msg.blocks.map((block) => ('text' in block ? block.text : ''))
        : [],
    )
    expect(texts.some((text) => text.includes('PARENT_SECRET'))).toBe(false)
    expect(texts.some((text) => text.includes('stack on parent shadow'))).toBe(true)
    expect(provider.requests[0]?.messages).toHaveLength(1)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('isolation worktree creates then removes a git worktree', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-wt-'))
    tempDirs.push(cwd)
    initWorktreeTestRepo(cwd)

    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)

    let liveCwd: string | undefined
    let existedDuring = false
    const recorder: Tool = {
      ...stubTool('Read'),
      async execute(_input, ctx) {
        liveCwd = ctx.turn.cwd
        existedDuring = Boolean(liveCwd && existsSync(liveCwd))
        return 'ok'
      },
    }
    const provider = createFakeProvider([
      toolThenStop('r1', 'Read', { path: 'unused.txt' }),
      textThenStop('isolated-ok'),
    ])
    const { tool } = createTestAgent({
      store,
      provider,
      tools: parentPool().map((item) => (item.name === 'Read' ? recorder : item)),
    })
    const result = await tool.execute(
      { prompt: 'work isolated', isolation: 'worktree' },
      makeCtx(makeTurn(session, { cwd })),
    )

    expect(result.startsWith('isolated-ok')).toBe(true)
    const last = result.trim().split('\n').at(-1)
    const parsed = JSON.parse(last ?? '') as {
      worktree: { path: string; dirty: boolean; pruned: boolean }
    }
    expect(parsed.worktree.dirty).toBe(false)
    expect(parsed.worktree.pruned).toBe(true)
    expect(existsSync(parsed.worktree.path)).toBe(false)
    expect(liveCwd?.startsWith(join(cwd, '.ravenclaw', 'worktrees') + '/')).toBe(true)
    expect(existedDuring).toBe(true)
    expect(liveCwd && existsSync(liveCwd)).toBe(false)

    const child = (await store.listSessions({ parentSessionId: session.id }))[0]
    expect(child?.cwd).toBe(cwd)
    expect(existsSync(child!.cwd)).toBe(true)

    const loaded = await resumeSession(store, child!.id)
    expect(loaded.session.cwd).toBe(cwd)
    expect(existsSync(loaded.session.cwd)).toBe(true)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('isolation worktree child sees parent project skills and permissions', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-wt-home-'))
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-wt-proj-'))
    tempDirs.push(home, cwd)
    const savedHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    initWorktreeTestRepo(cwd)

    const skillDir = join(cwd, '.ravenclaw', 'skills', 'from-parent')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: from-parent',
        'description: Project skill in the parent cwd',
        '---',
        '',
        'PARENT_PROJECT_SKILL_BODY',
      ].join('\n'),
    )
    writeFileSync(
      join(cwd, '.ravenclaw', 'permissions.json'),
      JSON.stringify([{ tool: 'Write', spec: {}, behavior: 'deny' }]),
    )

    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)

    let liveCwd: string | undefined
    let childProjectCwd: string | undefined
    const recorder: Tool = {
      ...stubTool('Read'),
      async execute(_input, ctx) {
        liveCwd = ctx.turn.cwd
        childProjectCwd = ctx.turn.projectCwd
        return 'ok'
      },
    }
    const writeStub = stubTool('Write')
    let writeCount = 0
    writeStub.execute = async () => {
      writeCount += 1
      return 'wrote'
    }

    const provider = createFakeProvider([
      toolThenStop('sk1', 'Skill', { name: 'from-parent' }),
      toolThenStop('w1', 'Write', { path: 'x.txt' }),
      toolThenStop('r1', 'Read', { path: 'unused.txt' }),
      textThenStop('isolated-ok'),
    ])
    const { tool } = createTestAgent({
      store,
      provider,
      tools: parentPool().map((item) => {
        if (item.name === 'Read') return recorder
        if (item.name === 'Skill') return skillTool
        if (item.name === 'Write') return writeStub
        return item
      }),
    })

    try {
      const result = await tool.execute(
        { prompt: 'use parent project files', isolation: 'worktree' },
        makeCtx(makeTurn(session, { cwd })),
      )

      expect(result.startsWith('isolated-ok')).toBe(true)
      expect(liveCwd?.startsWith(join(cwd, '.ravenclaw', 'worktrees') + '/')).toBe(true)
      expect(childProjectCwd).toBe(cwd)
      expect(writeCount).toBe(0)

      const children = await store.listSessions({ parentSessionId: session.id })
      expect(children).toHaveLength(1)
      const loaded = await store.loadSession(children[0]!.id)
      const skillResult = loaded.messages.find(
        (msg): msg is Extract<Message, { role: 'tool' }> =>
          msg.role === 'tool' && msg.toolUseId === 'sk1',
      )
      expect(skillResult?.ok).toBe(true)
      expect(skillResult?.blocks[0]?.text).toContain('PARENT_PROJECT_SKILL_BODY')

      const writeResult = loaded.messages.find(
        (msg): msg is Extract<Message, { role: 'tool' }> =>
          msg.role === 'tool' && msg.toolUseId === 'w1',
      )
      expect(writeResult?.ok).toBe(false)
      expect(writeResult?.blocks[0]?.text).toMatch(/denied by project rule/)

      expect(existsSync(join(skillDir, 'SKILL.md'))).toBe(true)
      expect(existsSync(join(cwd, '.ravenclaw', 'permissions.json'))).toBe(true)
      expect(liveCwd && existsSync(liveCwd)).toBe(false)
      expect(existsSync(cwd)).toBe(true)
    } finally {
      if (savedHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = savedHome
    }
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('parent skillAllowedTools binds the child tool list and turn', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)

    let childAllowed: string[] | undefined
    const recorder: Tool = {
      ...stubTool('Read'),
      async execute(_input, ctx) {
        childAllowed = ctx.turn.skillAllowedTools
        return 'ok'
      },
    }
    const provider = createFakeProvider([
      toolThenStop('r1', 'Read', { path: 'unused.txt' }),
      textThenStop('bound'),
    ])
    const { tool } = createTestAgent({
      store,
      provider,
      tools: parentPool().map((item) => (item.name === 'Read' ? recorder : item)),
    })
    const result = await tool.execute(
      { prompt: 'stay read-only' },
      makeCtx(makeTurn(session, { skillAllowedTools: ['Read'] })),
    )

    expect(result).toBe('bound')
    expect(childAllowed).toEqual(['Read'])

    const names = provider.requests[0]?.tools.map((entry) => entry.name) ?? []
    expect(names).toContain('Read')
    expect(names).toContain('Skill')
    expect(names).not.toContain('Edit')
    expect(names).not.toContain('Write')
    expect(names).not.toContain('Bash')
    expect(names).not.toContain('Agent')
    expect(names).not.toContain('EnterPlanMode')
    expect(names).not.toContain('ExitPlanMode')
  })

  test('disk agent ids are spawnable', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-disk-'))
    tempDirs.push(cwd)
    mkdirSync(join(cwd, '.ravenclaw', 'agents'), { recursive: true })
    writeFileSync(
      join(cwd, '.ravenclaw', 'agents', 'disk-helper.md'),
      '---\nname: disk-helper\nallowed-tools: Read\n---\nReview only.\n',
    )
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('reviewed')])
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute(
      { prompt: 'review', subagent: 'disk-helper' },
      makeCtx(makeTurn(session, { cwd })),
    )
    expect(result).toBe('reviewed')
    expect(provider.streamCount).toBe(1)
  })

  test('subagent not in root spawnableAgents returns an error and does not spawn', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('should not run')])
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute(
      { prompt: 'find files', subagent: 'root' },
      makeCtx(makeTurn(session)),
    )

    expect(result).toMatch(/not spawnable/i)
    expect(provider.streamCount).toBe(0)
    const children = await store.listSessions({ parentSessionId: session.id })
    expect(children).toHaveLength(0)
  })

  test('default general subagent is allowed without an explicit subagent field', async () => {
    const provider = createFakeProvider([textThenStop('ok')])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute({ prompt: 'list tools' }, makeCtx(makeTurn(session)))
    expect(result).toBe('ok')
    expect(provider.streamCount).toBe(1)
  })

  test('general inherits parent system; specialists use definition.systemPrompt', async () => {
    const parentSystem: SystemPart[] = [{ tier: 'stable', text: 'PARENT_SYSTEM_UNIQUE' }]
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)

    const generalProvider = createFakeProvider([textThenStop('g')])
    const general = createTestAgent({ store, provider: generalProvider, system: parentSystem })
    await general.tool.execute({ prompt: 'go', subagent: 'general' }, makeCtx(makeTurn(session)))
    expect(generalProvider.requests[0]?.system).toEqual(parentSystem)

    const finderProvider = createFakeProvider([textThenStop('f')])
    const finder = createTestAgent({ store, provider: finderProvider, system: parentSystem })
    await finder.tool.execute(
      { prompt: 'find', subagent: 'file-finder' },
      makeCtx(makeTurn(session)),
    )
    const finderSystem = finderProvider.requests[0]?.system ?? []
    expect(finderSystem).toHaveLength(1)
    expect(finderSystem[0]?.text).toContain('path — reason')
    expect(finderSystem.some((part) => part.text.includes('PARENT_SYSTEM_UNIQUE'))).toBe(false)

    const runnerProvider = createFakeProvider([textThenStop('r')])
    const runner = createTestAgent({ store, provider: runnerProvider, system: parentSystem })
    await runner.tool.execute(
      { prompt: 'run tests', subagent: 'command-runner' },
      makeCtx(makeTurn(session)),
    )
    const runnerSystem = runnerProvider.requests[0]?.system ?? []
    expect(runnerSystem).toHaveLength(1)
    expect(runnerSystem[0]?.text).toMatch(/command/i)
    expect(runnerSystem.some((part) => part.text.includes('PARENT_SYSTEM_UNIQUE'))).toBe(false)
  })

  test('file-finder child prompt asks for path — reason lines; empty last text is returned', async () => {
    const provider = createFakeProvider([textThenStop('')])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute(
      { prompt: 'find ts files', subagent: 'file-finder' },
      makeCtx(makeTurn(session)),
    )

    expect(result).toBe('')
    const texts = (provider.requests[0]?.messages ?? []).flatMap((msg) =>
      msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool'
        ? msg.blocks.map((block) => ('text' in block ? block.text : ''))
        : [],
    )
    expect(texts.some((text) => text.includes('path — reason'))).toBe(true)
    expect(texts.some((text) => text.includes('find ts files'))).toBe(true)
  })

  test('command-runner with command runs Bash once and skips the child loop', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)

    let bashCalls = 0
    let seenCommand: string | undefined
    const bash: Tool = {
      ...stubTool('Bash'),
      async execute(input) {
        bashCalls += 1
        seenCommand = (input as { command?: string }).command
        return 'stdout from ls\nexit_code=0\n'
      },
    }
    const provider = createFakeProvider([textThenStop('should not run')])
    const { tool } = createTestAgent({
      store,
      provider,
      tools: parentPool().map((item) => (item.name === 'Bash' ? bash : item)),
    })
    const result = await tool.execute(
      { prompt: 'run this', subagent: 'command-runner', command: 'ls -la' },
      makeCtx(makeTurn(session)),
    )

    expect(result).toContain('stdout from ls')
    expect(seenCommand).toBe('ls -la')
    expect(bashCalls).toBe(1)
    expect(provider.streamCount).toBe(0)
    const children = await store.listSessions({ parentSessionId: session.id })
    expect(children).toHaveLength(1)
  })

  test('command-runner long bash output runs one helper round', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)

    const longOut = 'x'.repeat(2000)
    const bash: Tool = {
      ...stubTool('Bash'),
      async execute() {
        return longOut
      },
    }
    const provider = createFakeProvider([textThenStop('summarized')])
    const { tool } = createTestAgent({
      store,
      provider,
      tools: parentPool().map((item) => (item.name === 'Bash' ? bash : item)),
    })
    const result = await tool.execute(
      { prompt: 'run this', subagent: 'command-runner', command: 'yes | head' },
      makeCtx(makeTurn(session)),
    )

    expect(result).toBe('summarized')
    expect(provider.streamCount).toBe(1)
    const texts = (provider.requests[0]?.messages ?? []).flatMap((msg) =>
      msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool'
        ? msg.blocks.map((block) => ('text' in block ? block.text : ''))
        : [],
    )
    expect(texts.some((text) => text.includes(longOut))).toBe(true)
  })

  test('includeMessageHistory copies parent messages and excludes the current Agent tool_use', async () => {
    const { fileFinderAgent } = await import('../agent/file-finder')
    const prev = fileFinderAgent.includeMessageHistory
    fileFinderAgent.includeMessageHistory = true
    try {
      const provider = createFakeProvider([textThenStop('found')])
      const store = createMemoryStore()
      const session = makeSession()
      await store.createSession(session)
      const { tool } = createTestAgent({ store, provider })
      const turn = makeTurn(session, {
        messages: [
          {
            id: 'u_parent',
            role: 'user',
            blocks: [{ type: 'text', text: 'PARENT_SECRET do not leak unless history' }],
            createdAt: 1,
          },
          {
            id: 'a_parent',
            role: 'assistant',
            blocks: [
              { type: 'text', text: 'searching' },
              {
                type: 'tool_use',
                id: 'agent_now',
                name: 'Agent',
                input: { prompt: 'find ts', subagent: 'file-finder' },
              },
            ],
            createdAt: 2,
          },
        ],
      })
      const result = await tool.execute(
        { prompt: 'find ts', subagent: 'file-finder' },
        makeCtx(turn),
      )
      expect(result).toBe('found')
      const texts = (provider.requests[0]?.messages ?? []).flatMap((msg) =>
        msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool'
          ? msg.blocks.map((block) => ('text' in block ? block.text : ''))
          : [],
      )
      expect(texts.some((text) => text.includes('PARENT_SECRET'))).toBe(true)
      expect(texts.some((text) => text.includes('find ts'))).toBe(true)
      expect(
        (provider.requests[0]?.messages ?? []).some(
          (msg) =>
            msg.role === 'assistant' &&
            msg.blocks.some((block) => block.type === 'tool_use' && block.id === 'agent_now'),
        ),
      ).toBe(false)
    } finally {
      fileFinderAgent.includeMessageHistory = prev
    }
  })

  test('child token usage is added to the parent turn after the child completes', async () => {
    const usage: TokenUsage = { input: 11, output: 7, cacheRead: 3, cacheWrite: 2 }
    const provider = createFakeProvider([
      [
        { type: 'text_delta', text: 'done' },
        { type: 'usage', usage },
        { type: 'stop', reason: 'end' },
      ],
    ])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const { tool } = createTestAgent({ store, provider })
    const turn = makeTurn(session, {
      usage: { input: 4, output: 1, cacheRead: 0, cacheWrite: 1 },
    })
    const result = await tool.execute({ prompt: 'work' }, makeCtx(turn))
    expect(result).toBe('done')
    expect(turn.usage).toEqual({ input: 15, output: 8, cacheRead: 3, cacheWrite: 3 })
  })

  test('parallel agents run two children and ignore the top-level prompt', async () => {
    function replyFromPrompt() {
      return async function* (req: ProviderRequest) {
        const texts = req.messages.flatMap((msg) =>
          msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool'
            ? msg.blocks.map((block) => ('text' in block ? block.text : ''))
            : [],
        )
        const prompt = texts.find((text) => text.includes('task-a') || text.includes('task-b')) ?? ''
        const label = prompt.includes('task-a') ? 'out-a' : 'out-b'
        yield { type: 'text_delta' as const, text: label }
        yield { type: 'stop' as const, reason: 'end' }
      }
    }
    const provider = createFakeProvider([replyFromPrompt(), replyFromPrompt()])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const { tool } = createTestAgent({ store, provider })
    const turn = makeTurn(session, {
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    })
    const result = await tool.execute(
      {
        prompt: 'TOP_LEVEL_SHOULD_NOT_RUN',
        agents: [
          { prompt: 'task-a', subagent: 'general' },
          { prompt: 'task-b', subagent: 'file-finder' },
        ],
      },
      makeCtx(turn),
    )

    expect(result).toBe('## 1 (general)\nout-a\n\n## 2 (file-finder)\nout-b')
    expect(provider.streamCount).toBe(2)
    const children = await store.listSessions({ parentSessionId: session.id })
    expect(children).toHaveLength(2)
    const allReqText = provider.requests.flatMap((req) =>
      req.messages.flatMap((msg) =>
        msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool'
          ? msg.blocks.map((block) => ('text' in block ? block.text : ''))
          : [],
      ),
    )
    expect(allReqText.some((text) => text.includes('TOP_LEVEL_SHOULD_NOT_RUN'))).toBe(false)
    expect(tool.isConcurrencySafe({ prompt: 'x', agents: [{ prompt: 'a' }] })).toBe(false)
  })

  test('parallel agents include rejected reasons', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const orig = store.persistUser.bind(store)
    store.persistUser = async (sessionId, message) => {
      const text =
        message.blocks[0] && message.blocks[0].type === 'text' ? message.blocks[0].text : ''
      if (text.includes('fail-child')) {
        throw new PersistError('readonly', 'second child persist failed')
      }
      return orig(sessionId, message)
    }
    const provider = createFakeProvider([textThenStop('first-ok'), textThenStop('should-not')])
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute(
      {
        prompt: 'ignored',
        agents: [{ prompt: 'ok-child' }, { prompt: 'fail-child', subagent: 'general' }],
      },
      makeCtx(makeTurn(session)),
    )

    expect(result).toContain('## 1 (general)\nfirst-ok')
    expect(result).toContain('## 2 (general)')
    expect(result).toMatch(/second child persist failed/)
  })

  test('takeChildOutput is preferred over last assistant text', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    let childId: string | undefined
    const orig = store.createSession.bind(store)
    store.createSession = async (next) => {
      if (next.parentSessionId === session.id) childId = next.id
      return orig(next)
    }
    const provider = createFakeProvider([
      async function* () {
        expect(childId).toBeDefined()
        setChildOutput(childId!, 'structured-out')
        yield { type: 'text_delta' as const, text: 'last message text' }
        yield { type: 'stop' as const, reason: 'end' }
      },
    ])
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute({ prompt: 'produce output' }, makeCtx(makeTurn(session)))
    expect(result).toBe('structured-out')
    expect(result).not.toBe('last message text')
  })

  test('unknown subagent in agents[] is reported and does not spawn that child', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('ok')])
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute(
      {
        prompt: 'ignored',
        agents: [
          { prompt: 'good', subagent: 'general' },
          { prompt: 'bad', subagent: 'nope' },
        ],
      },
      makeCtx(makeTurn(session)),
    )

    expect(result).toContain('## 1 (general)\nok')
    expect(result).toMatch(/## 2 \(nope\)/)
    expect(result).toMatch(/unknown subagent|not spawnable/i)
    expect(provider.streamCount).toBe(1)
    const children = await store.listSessions({ parentSessionId: session.id })
    expect(children).toHaveLength(1)
  })

  test('reviewer has no tools and receives parent history', async () => {
    const provider = createFakeProvider([textThenStop('no findings')])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const { tool } = createTestAgent({ store, provider })
    const turn = makeTurn(session, {
      messages: [
        {
          id: 'u_parent',
          role: 'user',
          blocks: [{ type: 'text', text: 'PARENT_SECRET recent edit in src/a.ts' }],
          createdAt: 1,
        },
        {
          id: 'a_parent',
          role: 'assistant',
          blocks: [
            { type: 'text', text: 'delegating review' },
            {
              type: 'tool_use',
              id: 'agent_now',
              name: 'Agent',
              input: { prompt: 'review edits', subagent: 'reviewer' },
            },
          ],
          createdAt: 2,
        },
      ],
    })
    const result = await tool.execute(
      { prompt: 'review edits', subagent: 'reviewer' },
      makeCtx(turn),
    )
    expect(result).toBe('no findings')
    expect(provider.requests[0]?.tools.map((entry) => entry.name) ?? []).toEqual([])
    const texts = (provider.requests[0]?.messages ?? []).flatMap((msg) =>
      msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool'
        ? msg.blocks.map((block) => ('text' in block ? block.text : ''))
        : [],
    )
    expect(texts.some((text) => text.includes('PARENT_SECRET'))).toBe(true)
    expect(
      (provider.requests[0]?.messages ?? []).some(
        (msg) =>
          msg.role === 'assistant' &&
          msg.blocks.some((block) => block.type === 'tool_use' && block.id === 'agent_now'),
      ),
    ).toBe(false)
  })

  test('researcher-web child tools are WebSearch and Fetch when present', async () => {
    const provider = createFakeProvider([textThenStop('cited')])
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const { tool } = createTestAgent({
      store,
      provider,
      tools: [...parentPool(), stubTool('WebSearch'), stubTool('Fetch')],
    })
    await tool.execute(
      { prompt: 'research bun test', subagent: 'researcher-web' },
      makeCtx(makeTurn(session)),
    )
    expect(provider.requests[0]?.tools.map((entry) => entry.name) ?? []).toEqual([
      'WebSearch',
      'Fetch',
    ])
  })

  test('agents[] longer than MAX_PARALLEL_CHILDREN is rejected without spawning', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('should-not')])
    const { tool } = createTestAgent({ store, provider })
    const agents = Array.from({ length: MAX_PARALLEL_CHILDREN + 1 }, (_, i) => ({
      prompt: `child-${i}`,
    }))
    const result = await tool.execute({ prompt: 'ignored', agents }, makeCtx(makeTurn(session)))
    expect(result).toBe('Agent failed: at most 6 concurrent agents (0 running)')
    expect(provider.streamCount).toBe(0)
    expect(await store.listSessions({ parentSessionId: session.id })).toHaveLength(0)
  })

  test('run_in_background with agents[] is rejected', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('should-not')])
    const { tool } = createTestAgent({ store, provider })
    const tasks = createTaskRegistry()
    const ctx = { ...makeCtx(makeTurn(session)), tasks }
    const result = await tool.execute(
      {
        prompt: 'ignored',
        run_in_background: true,
        agents: [{ prompt: 'one' }, { prompt: 'two' }],
      },
      ctx,
    )
    expect(result).toBe('Agent failed: agents[] cannot run in the background')
    expect(provider.streamCount).toBe(0)
    expect(tasks.list()).toHaveLength(0)
  })

  test('run_in_background returns dispatched JSON and enqueues mailbox on complete', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-bg-'))
    tempDirs.push(home)
    const savedHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    const session = makeSession()
    const store = createMemoryStore()
    try {
      await store.createSession(session)
      const provider = createFakeProvider([textThenStop('bg-done')])
      const activity: AgentActivityEvent[] = []
      const { tool } = createTestAgent({ store, provider, onAgentActivity: (event) => { activity.push(event) } })
      const tasks = createTaskRegistry()
      const turn = makeTurn(session)
      const ctx = { ...makeCtx(turn), tasks }
      const result = await tool.execute({ prompt: 'bg work', run_in_background: true }, ctx)
      const parsed = JSON.parse(result) as {
        status: string
        taskId: string
        childSessionId: string
      }
      expect(parsed).toEqual({
        status: 'dispatched',
        taskId: parsed.taskId,
        childSessionId: parsed.childSessionId,
      })
      expect(parsed.taskId.length).toBeGreaterThan(0)
      expect(parsed.childSessionId.length).toBeGreaterThan(0)
      expect(result).not.toContain('\n')

      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        const task = tasks.get(parsed.taskId)
        if (task && task.status !== 'running') break
        await Bun.sleep(10)
      }
      expect(tasks.get(parsed.taskId)?.status).toBe('completed')
      const children = await store.listSessions({ parentSessionId: session.id })
      expect(children).toHaveLength(1)
      expect(children[0]?.id).toBe(parsed.childSessionId)
      expect(activity[0]).toMatchObject({ type: 'started', id: parsed.childSessionId, parentId: session.id, taskId: parsed.taskId })
      expect(activity).toContainEqual({ type: 'stream', id: parsed.childSessionId, event: { type: 'text_delta', text: 'bg-done' } })
      expect(activity.at(-1)).toEqual({ type: 'finished', id: parsed.childSessionId, status: 'completed', result: 'bg-done' })

      const notices = await drainAgentMail(store, session.id)
      expect(notices).toHaveLength(1)
      expect(notices[0]).toBe(`subagent finished (${parsed.taskId}):\nbg-done`)
    } finally {
      await drainAgentMail(store, session.id)
      if (savedHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = savedHome
    }
  })

  test('background spawn attaches the child engine so TaskSteer works', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-steer-attach-'))
    tempDirs.push(home)
    const savedHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    const session = makeSession()
    const store = createMemoryStore()
    try {
      await store.createSession(session)
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const slow: Tool = {
        ...stubTool('Read'),
        async execute(_input, ctx) {
          await new Promise<void>((resolve, reject) => {
            if (ctx.signal.aborted) {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
              return
            }
            const timer = setTimeout(resolve, 2_000)
            ctx.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer)
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
              },
              { once: true },
            )
          })
          return 'slow-done'
        },
      }
      const provider = createFakeProvider([
        toolThenStop('r1', 'Read', { path: 'x' }),
        textThenStop('after-steer'),
      ])
      const { tool } = createTestAgent({
        store,
        provider,
        tools: parentPool().map((item) => (item.name === 'Read' ? slow : item)),
      })
      const tasks = createTaskRegistry()
      const ctx = { ...makeCtx(makeTurn(session)), tasks }
      const dispatched = JSON.parse(
        await tool.execute({ prompt: 'bg', run_in_background: true }, ctx),
      ) as { taskId: string }
      const deadline = Date.now() + 2000
      let started = false
      while (Date.now() < deadline) {
        const hit = tasks.steer(dispatched.taskId, 'turn left')
        if (hit.ok) {
          started = true
          break
        }
        expect(hit.error === 'agent not started' || hit.error === 'not a live agent task').toBe(true)
        await Bun.sleep(10)
      }
      expect(started).toBe(true)
      tasks.kill(dispatched.taskId)
    } finally {
      if (savedHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = savedHome
    }
  })

  test('TaskSteer suffixes the next child tool result and does not re-execute', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-steer-inject-'))
    tempDirs.push(home)
    const savedHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    const session = makeSession()
    const store = createMemoryStore()
    try {
      await store.createSession(session)
      let executes = 0
      let release!: () => void
      const started = new Promise<void>((resolve) => {
        release = resolve
      })
      const slow: Tool = {
        ...stubTool('Read'),
        async execute() {
          executes += 1
          release()
          await Bun.sleep(80)
          return 'tool-body'
        },
      }
      const provider = createFakeProvider([
        toolThenStop('r1', 'Read', { path: 'x' }),
        textThenStop('final'),
      ])
      const { tool } = createTestAgent({
        store,
        provider,
        tools: parentPool().map((item) => (item.name === 'Read' ? slow : item)),
      })
      const tasks = createTaskRegistry()
      const ctx = { ...makeCtx(makeTurn(session)), tasks }
      const dispatched = JSON.parse(
        await tool.execute({ prompt: 'bg', run_in_background: true }, ctx),
      ) as { taskId: string }
      await started
      const steered = await taskSteerTool.execute(
        { taskId: dispatched.taskId, text: 'prefer grep' },
        { ...ctx, tasks },
      )
      expect(steered.startsWith(`steered ${dispatched.taskId}`)).toBe(true)
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        if (tasks.get(dispatched.taskId)?.status !== 'running') break
        await Bun.sleep(10)
      }
      expect(executes).toBe(1)
      const output = tasks.readOutput(dispatched.taskId) ?? ''
      expect(output).toContain('final')
    } finally {
      if (savedHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = savedHome
    }
  })

  test('command-runner one-shot persists tool_use before Bash.execute', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)

    const order: string[] = []
    const origPersist = store.persistToolCalls.bind(store)
    store.persistToolCalls = async (sessionId, message) => {
      order.push('persistToolCalls')
      return origPersist(sessionId, message)
    }

    let bashCalls = 0
    const bash: Tool = {
      ...stubTool('Bash'),
      async execute(input) {
        order.push('execute')
        bashCalls += 1
        return `ran ${(input as { command?: string }).command}`
      },
    }
    const provider = createFakeProvider([textThenStop('should not run')])
    const { tool } = createTestAgent({
      store,
      provider,
      tools: parentPool().map((item) => (item.name === 'Bash' ? bash : item)),
    })
    const result = await tool.execute(
      { prompt: 'run this', subagent: 'command-runner', command: 'ls -la' },
      makeCtx(makeTurn(session)),
    )

    expect(result).toContain('ran ls -la')
    expect(bashCalls).toBe(1)
    expect(provider.streamCount).toBe(0)
    expect(order).toEqual(['persistToolCalls', 'execute'])

    const child = (await store.listSessions({ parentSessionId: session.id }))[0]
    expect(child).toBeDefined()
    const loaded = await store.loadSession(child!.id)
    const asst = loaded.messages.find(
      (msg): msg is Extract<Message, { role: 'assistant' }> =>
        msg.role === 'assistant' &&
        msg.blocks.some((block) => block.type === 'tool_use' && block.name === 'Bash'),
    )
    expect(asst).toBeDefined()
    const toolUse = asst?.blocks.find(
      (block): block is Extract<(typeof asst.blocks)[number], { type: 'tool_use' }> =>
        block.type === 'tool_use' && block.name === 'Bash',
    )
    expect(toolUse?.input).toEqual({ command: 'ls -la' })
    const toolResult = loaded.messages.find(
      (msg): msg is Extract<Message, { role: 'tool' }> =>
        msg.role === 'tool' && msg.toolUseId === toolUse?.id,
    )
    expect(toolResult?.ok).toBe(true)
    expect(toolResult?.blocks[0]?.text).toContain('ran ls -la')
  })

  test('command-runner persistToolCalls failure does not execute Bash', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    store.persistToolCalls = async () => {
      throw new PersistError('readonly', 'cannot persist child tool_use')
    }

    let bashCalls = 0
    const bash: Tool = {
      ...stubTool('Bash'),
      async execute() {
        bashCalls += 1
        return 'should not run'
      },
    }
    const provider = createFakeProvider([textThenStop('should not run')])
    const { tool } = createTestAgent({
      store,
      provider,
      tools: parentPool().map((item) => (item.name === 'Bash' ? bash : item)),
    })
    const result = await tool.execute(
      { prompt: 'run this', subagent: 'command-runner', command: 'echo hi' },
      makeCtx(makeTurn(session)),
    )

    expect(bashCalls).toBe(0)
    expect(provider.streamCount).toBe(0)
    expect(result).toMatch(/persist_failed/)
  })

  test('spawnChild persistUsers once via submitMessage (one user row, not two)', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('child done')])
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute({ prompt: 'single user row' }, makeCtx(makeTurn(session)))
    expect(result).toBe('child done')

    const child = (await store.listSessions({ parentSessionId: session.id }))[0]
    expect(child).toBeDefined()
    const loaded = await store.loadSession(child!.id)
    const users = loaded.messages.filter((msg) => msg.role === 'user')
    expect(users).toHaveLength(1)
    const text = users[0]?.blocks[0]?.type === 'text' ? users[0].blocks[0].text : ''
    expect(text).toContain('single user row')
  })

  test('child SessionEngine writes round_end with the child session id', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-log-'))
    tempDirs.push(home)
    const savedHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    try {
      const store = createMemoryStore()
      const session = makeSession()
      await store.createSession(session)
      const provider = createFakeProvider([textThenStop('child done')])
      const { tool } = createTestAgent({ store, provider })
      const result = await tool.execute(
        { prompt: 'SECRET_PROMPT_BODY' },
        makeCtx(makeTurn(session)),
      )
      expect(result).toBe('child done')

      const child = (await store.listSessions({ parentSessionId: session.id }))[0]
      expect(child).toBeDefined()
      const raw = readFileSync(join(home, 'logs', 'ravenclaw.log'), 'utf8')
      expect(raw).not.toContain('SECRET_PROMPT_BODY')
      const events = raw
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { type: string; sessionId?: string; reason?: string })
      expect(events).toContainEqual({
        type: 'round_end',
        sessionId: child!.id,
        reason: 'completed',
      })
      expect(events.every((event) => event.sessionId !== session.id)).toBe(true)
    } finally {
      if (savedHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = savedHome
    }
  })

  test('child persist_failed writes type persist_failed without prompt text', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-log-fail-'))
    tempDirs.push(home)
    const savedHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    try {
      const store = createMemoryStore()
      const session = makeSession()
      await store.createSession(session)
      store.persistAssistant = async () => {
        throw new PersistError('locked', 'cannot persist')
      }
      const provider = createFakeProvider([textThenStop('should not leak')])
      const { tool } = createTestAgent({ store, provider })
      await tool.execute({ prompt: 'SECRET_PROMPT_BODY' }, makeCtx(makeTurn(session)))

      const child = (await store.listSessions({ parentSessionId: session.id }))[0]
      expect(child).toBeDefined()
      const raw = readFileSync(join(home, 'logs', 'ravenclaw.log'), 'utf8')
      expect(raw).not.toContain('SECRET_PROMPT_BODY')
      expect(raw).not.toContain('should not leak')
      expect(raw).not.toContain('"prompt"')
      const events = raw
        .split('\n')
        .filter((line) => line !== '')
        .map(
          (line) =>
            JSON.parse(line) as { type: string; sessionId?: string; reason?: string; error?: string },
        )
      expect(
        events.some(
          (event) =>
            event.type === 'round_end' &&
            event.sessionId === child!.id &&
            event.reason === 'persist_failed',
        ),
      ).toBe(true)
      const failed = events.find((event) => event.type === 'persist_failed')
      expect(failed).toMatchObject({ type: 'persist_failed', sessionId: child!.id })
      expect(failed?.error).toBe('cannot persist')
    } finally {
      if (savedHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = savedHome
    }
  })

  test('isolation worktree falls back to parent cwd when not a git repo', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-nowt-'))
    tempDirs.push(cwd)
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('fallback')])
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute(
      { prompt: 'no git', isolation: 'worktree' },
      makeCtx(makeTurn(session, { cwd })),
    )
    expect(result).toBe('fallback')
    const child = (await store.listSessions({ parentSessionId: session.id }))[0]
    expect(child?.cwd).toBe(cwd)
  })

  test('isolation worktree dirty reports path and keeps the tree', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-wt-dirty-'))
    tempDirs.push(cwd)
    initWorktreeTestRepo(cwd)
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    const writer: Tool = {
      ...stubTool('Write'),
      async execute(_input, ctx) {
        writeFileSync(join(ctx.turn.cwd, 'scratch.txt'), 'keep\n')
        return 'wrote'
      },
    }
    const provider = createFakeProvider([
      toolThenStop('w1', 'Write', { path: 'scratch.txt', content: 'keep' }),
      textThenStop('dirty-ok'),
    ])
    const { tool } = createTestAgent({
      store,
      provider,
      tools: parentPool().map((item) => (item.name === 'Write' ? writer : item)),
    })
    const result = await tool.execute(
      { prompt: 'dirty', isolation: 'worktree' },
      makeCtx(makeTurn(session, { cwd })),
    )
    const last = result.trim().split('\n').at(-1)
    const parsed = JSON.parse(last ?? '') as {
      worktree: { path: string; dirty: boolean; pruned: boolean }
    }
    expect(parsed.worktree.dirty).toBe(true)
    expect(parsed.worktree.pruned).toBe(false)
    expect(existsSync(parsed.worktree.path)).toBe(true)
    expect(existsSync(join(parsed.worktree.path, 'scratch.txt'))).toBe(true)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('isolation worktree reports commits with branch, count, head and merge command', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-wt-commit-'))
    tempDirs.push(cwd)
    initWorktreeTestRepo(cwd)
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    let head = ''
    const writer: Tool = {
      ...stubTool('Write'),
      async execute(_input, ctx) {
        const at = { cwd: ctx.turn.cwd, encoding: 'utf8' as const }
        spawnSync('git', worktreeTestCommitArgs('--allow-empty', '-m', 'child work'), at)
        head = spawnSync('git', ['rev-parse', 'HEAD'], at).stdout.trim()
        return 'committed'
      },
    }
    const { tool } = createTestAgent({
      store,
      provider: createFakeProvider([
        toolThenStop('w1', 'Write', { path: 'x', content: 'x' }),
        textThenStop('commit-ok'),
      ]),
      tools: parentPool().map((item) => (item.name === 'Write' ? writer : item)),
    })
    const result = await tool.execute(
      { prompt: 'commit', isolation: 'worktree' },
      makeCtx(makeTurn(session, { cwd })),
    )
    const child = (await store.listSessions({ parentSessionId: session.id }))[0]
    const branch = `raven/child-${child!.id.slice(0, 8)}`
    const parsed = JSON.parse(result.trim().split('\n').at(-1) ?? '')
    expect(parsed.worktree.pruned).toBe(true)
    expect(parsed.worktree.commits).toEqual([{ branch, count: 1, head, merge: `git merge ${branch}` }])
    const tip = spawnSync('git', ['rev-parse', branch], { cwd, encoding: 'utf8' }).stdout.trim()
    expect(tip).toBe(head)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('a PersistError from an isolated child names the branch that kept its commits', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-wt-persist-'))
    tempDirs.push(cwd)
    initWorktreeTestRepo(cwd)
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    let broken = false
    const writer: Tool = {
      ...stubTool('Write'),
      async execute(_input, ctx) {
        spawnSync('git', worktreeTestCommitArgs('--allow-empty', '-m', 'child work'), { cwd: ctx.turn.cwd })
        broken = true
        return 'committed'
      },
    }
    const failing = new Proxy(store, {
      get(target, key) {
        const value = Reflect.get(target, key)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          if (broken && key === 'upsertSession') throw new PersistError('unknown', 'disk gone')
          return value.apply(target, args)
        }
      },
    })
    const { tool } = createTestAgent({
      store: failing,
      provider: createFakeProvider([
        toolThenStop('w1', 'Write', { path: 'x', content: 'x' }),
        textThenStop('never'),
      ]),
      tools: parentPool().map((item) => (item.name === 'Write' ? writer : item)),
    })
    const failure = await tool
      .execute({ prompt: 'commit', isolation: 'worktree' }, makeCtx(makeTurn(session, { cwd })))
      .then((text) => new Error(`resolved: ${text}`), (error: unknown) => error as Error)
    expect(failure).toBeInstanceOf(PersistError)
    expect(failure.message).toMatch(/^disk gone; child commits kept on branch raven\/child-/)
  }, GIT_WORKTREE_TEST_TIMEOUT_MS)

  test('isolation none does not append a worktree line', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('plain')])
    const { tool } = createTestAgent({ store, provider })
    const result = await tool.execute({ prompt: 'no wt' }, makeCtx(makeTurn(session)))
    expect(result).toBe('plain')
    expect(result).not.toContain('{"worktree"')
  })
})

function writeDiskAgent(cwd: string, name: string, frontmatter: string): void {
  mkdirSync(join(cwd, '.ravenclaw', 'agents'), { recursive: true })
  writeFileSync(
    join(cwd, '.ravenclaw', 'agents', `${name}.md`),
    `---\nname: ${name}\n${frontmatter}---\nBody for ${name}.\n`,
  )
}

function toolNamesOf(req: ProviderRequest | undefined): string[] {
  return req?.tools.map((entry) => entry.name) ?? []
}

describe('agent graph', () => {
  test('a child with edges gets the Agent tool and can spawn a listed id', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-graph-'))
    tempDirs.push(cwd)
    writeDiskAgent(cwd, 'lead', 'allowed-tools: Read\nspawnable-agents: file-finder\n')
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    const provider = createFakeProvider([
      toolThenStop('nested_1', 'Agent', { prompt: 'find it', subagent: 'file-finder' }),
      textThenStop('found nested'),
      textThenStop('lead done'),
    ])
    const { tool } = createTestAgent({ store, provider, askUser: async () => 'allow' })
    const result = await tool.execute(
      { prompt: 'go', subagent: 'lead' },
      makeCtx(makeTurn(session, { cwd })),
    )

    expect(result).toBe('lead done')
    expect(toolNamesOf(provider.requests[0])).toEqual(['Read', 'Agent'])
    expect(toolNamesOf(provider.requests[1])).toEqual(['Read', 'Grep', 'Glob'])
    expect(JSON.stringify(provider.requests[2]?.messages)).toContain('found nested')
    const [leadSession] = await store.listSessions({ parentSessionId: session.id })
    expect(leadSession).toBeDefined()
    const grandchildren = await store.listSessions({ parentSessionId: leadSession!.id })
    expect(grandchildren).toHaveLength(1)
  })

  test('edge check: a child may spawn only its listed ids', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-edges-'))
    tempDirs.push(cwd)
    writeDiskAgent(cwd, 'lead', 'spawnable-agents: file-finder\n')
    writeDiskAgent(cwd, 'other', '')
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('should-not')])
    const { tool } = createTestAgent({ store, provider })
    const turn = makeTurn(session, { cwd, agentId: 'lead', agentDepth: 1 })

    for (const subagent of ['general', 'other', 'reviewer']) {
      const text = await tool.execute({ prompt: 'x', subagent }, makeCtx(turn))
      expect(text).toBe(`Subagent '${subagent}' is not spawnable`)
    }
    expect(await tool.execute({ prompt: 'x' }, makeCtx(turn))).toBe(
      "Subagent 'general' is not spawnable",
    )
    expect(provider.streamCount).toBe(0)
    expect(await store.listSessions({ parentSessionId: session.id })).toHaveLength(0)

    const ok = await tool.execute({ prompt: 'x', subagent: 'file-finder' }, makeCtx(turn))
    expect(ok).toBe('should-not')
    const [child] = await store.listSessions({ parentSessionId: session.id })
    expect(child).toBeDefined()
  })

  test('depth limit: a depth-2 child has no Agent tool even with edges', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-depth-'))
    tempDirs.push(cwd)
    writeDiskAgent(cwd, 'alpha', 'allowed-tools: Read\nspawnable-agents: beta\n')
    writeDiskAgent(cwd, 'beta', 'allowed-tools: Read\nspawnable-agents: alpha\n')
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    const provider = createFakeProvider([
      toolThenStop('nested_1', 'Agent', { prompt: 'deeper', subagent: 'beta' }),
      textThenStop('beta done'),
      textThenStop('alpha done'),
    ])
    const { tool } = createTestAgent({ store, provider, askUser: async () => 'allow' })
    const result = await tool.execute(
      { prompt: 'go', subagent: 'alpha' },
      makeCtx(makeTurn(session, { cwd })),
    )
    expect(result).toBe('alpha done')
    expect(toolNamesOf(provider.requests[0])).toEqual(['Read', 'Agent'])
    expect(toolNamesOf(provider.requests[1])).toEqual(['Read'])
  })

  test('maxAgentDepth 1 keeps Agent out of every child pool', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-depth1-'))
    tempDirs.push(cwd)
    writeDiskAgent(cwd, 'alpha', 'allowed-tools: Read\nspawnable-agents: file-finder\n')
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('alpha done')])
    const { tool } = createTestAgent({ store, provider, maxAgentDepth: 1 })
    await tool.execute({ prompt: 'go', subagent: 'alpha' }, makeCtx(makeTurn(session, { cwd })))
    expect(toolNamesOf(provider.requests[0])).toEqual(['Read'])
  })

  test('background agents are root-only: nested background is refused before any slot', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-bg-root-'))
    tempDirs.push(cwd)
    // A regression would write task logs under home; keep them out of the real one.
    const savedHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = cwd
    writeDiskAgent(cwd, 'lead', 'spawnable-agents: file-finder\n')
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    const provider = createFakeProvider(
      Array.from({ length: 6 }, () => textThenStop('ok')),
    )
    const { tool } = createTestAgent({ store, provider })
    const tasks = createTaskRegistry()
    const nested = { ...makeCtx(makeTurn(session, { cwd, agentId: 'lead', agentDepth: 1 })), tasks }
    const forms = [
      { prompt: 'x', subagent: 'file-finder', run_in_background: true },
      {
        prompt: 'x',
        run_in_background: true,
        agents: [{ prompt: 'a', subagent: 'file-finder' }],
      },
      {
        prompt: 'x',
        agents: [
          { prompt: 'a', subagent: 'file-finder' },
          { prompt: 'b', subagent: 'file-finder', run_in_background: true },
        ],
      },
    ]
    try {
      for (let i = 0; i < 3; i++) {
        for (const input of forms) {
          expect(await tool.execute(input, nested)).toBe(
            'Agent failed: background agents are root-only',
          )
        }
      }
    } finally {
      tasks.killAll()
      if (savedHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = savedHome
    }
    expect(provider.streamCount).toBe(0)
    expect(tasks.list()).toHaveLength(0)
    expect(await store.listSessions({ parentSessionId: session.id })).toHaveLength(0)

    // No slot leaked: the root can still run a full batch.
    const batch = Array.from({ length: 6 }, (_, i) => ({ prompt: `p${i}` }))
    const out = await tool.execute(
      { prompt: 'ignored', agents: batch },
      makeCtx(makeTurn(session, { cwd })),
    )
    expect(out.startsWith('Agent failed')).toBe(false)
    expect(provider.streamCount).toBe(6)
  })

  test('in-tool depth guard rejects a call at maxAgentDepth', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-guard-'))
    tempDirs.push(cwd)
    writeDiskAgent(cwd, 'alpha', 'spawnable-agents: beta\n')
    writeDiskAgent(cwd, 'beta', '')
    const store = createMemoryStore()
    const session = makeSession({ cwd })
    await store.createSession(session)
    const provider = createFakeProvider([textThenStop('should-not')])
    const { tool } = createTestAgent({ store, provider })
    const text = await tool.execute(
      { prompt: 'x', subagent: 'beta' },
      makeCtx(makeTurn(session, { cwd, agentId: 'alpha', agentDepth: 2 })),
    )
    expect(text).toBe('Agent failed: max agent depth 2 reached')
    expect(provider.streamCount).toBe(0)
    expect(await store.listSessions({ parentSessionId: session.id })).toHaveLength(0)
  })

  test('background agents and batches share one concurrency budget', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ravenclaw-agent-budget-'))
    tempDirs.push(home)
    const savedHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    const session = makeSession()
    const store = createMemoryStore()
    const lastUserText = (req: ProviderRequest) =>
      JSON.stringify(req.messages.filter((m) => m.role === 'user').at(-1) ?? '')
    const provider: Provider = {
      id: 'fake',
      apiMode: 'openai_compat',
      profile: (model: string) => defaultModel(model),
      async *stream(req: ProviderRequest, signal: AbortSignal) {
        if (lastUserText(req).includes('HANG')) {
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve()
            else signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return
        }
        yield { type: 'text_delta' as const, text: 'ok' }
        yield { type: 'stop' as const, reason: 'end' }
      },
    }
    try {
      await store.createSession(session)
      const { tool } = createTestAgent({ store, provider })
      const tasks = createTaskRegistry()
      const ctx = { ...makeCtx(makeTurn(session)), tasks }
      for (let i = 0; i < 4; i++) {
        const out = await tool.execute({ prompt: `HANG ${i}`, run_in_background: true }, ctx)
        expect(JSON.parse(out).status).toBe('dispatched')
      }
      const batch = [{ prompt: 'a' }, { prompt: 'b' }, { prompt: 'c' }]
      expect(await tool.execute({ prompt: 'ignored', agents: batch }, ctx)).toBe(
        'Agent failed: at most 6 concurrent agents (4 running)',
      )

      const pair = await tool.execute(
        { prompt: 'ignored', agents: [{ prompt: 'a' }, { prompt: 'b' }] },
        ctx,
      )
      expect(pair).toBe('## 1 (general)\nok\n\n## 2 (general)\nok')

      for (let i = 4; i < 6; i++) {
        await tool.execute({ prompt: `HANG ${i}`, run_in_background: true }, ctx)
      }
      expect(await tool.execute({ prompt: 'HANG 6', run_in_background: true }, ctx)).toBe(
        'Agent failed: at most 6 concurrent agents (6 running)',
      )
      expect(await tool.execute({ prompt: 'single' }, ctx)).toBe(
        'Agent failed: at most 6 concurrent agents (6 running)',
      )

      tasks.killAll()
      const deadline = Date.now() + 3000
      let freed = ''
      while (Date.now() < deadline) {
        freed = await tool.execute({ prompt: 'ignored', agents: batch }, ctx)
        if (!freed.startsWith('Agent failed')) break
        await Bun.sleep(10)
      }
      expect(freed).toBe('## 1 (general)\nok\n\n## 2 (general)\nok\n\n## 3 (general)\nok')
    } finally {
      await drainAgentMail(store, session.id)
      if (savedHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = savedHome
    }
  })

  test('separate Agent tool instances do not share a budget', async () => {
    const store = createMemoryStore()
    const session = makeSession()
    await store.createSession(session)
    const six = Array.from({ length: 6 }, (_, i) => ({ prompt: `c${i}` }))
    const first = createTestAgent({ store, provider: createFakeProvider([]) })
    const second = createTestAgent({ store, provider: createFakeProvider([]) })
    const [a, b] = await Promise.all([
      first.tool.execute({ prompt: 'x', agents: six }, makeCtx(makeTurn(session))),
      second.tool.execute({ prompt: 'x', agents: six }, makeCtx(makeTurn(session))),
    ])
    expect(a).not.toContain('Agent failed')
    expect(b).not.toContain('Agent failed')
  })

  test("outputMode 'all_messages' joins every child assistant text", async () => {
    const original = catalogModule.getAgentDefinition
    const spy = spyOn(catalogModule, 'getAgentDefinition').mockImplementation((id, cwd) =>
      id === 'general' ? { ...generalAgent, outputMode: 'all_messages' } : original(id, cwd),
    )
    try {
      const store = createMemoryStore()
      const session = makeSession()
      await store.createSession(session)
      const provider = createFakeProvider([
        [
          { type: 'text_delta', text: 'first part' },
          { type: 'tool_call', id: 'r1', name: 'Read', input: {} },
          { type: 'stop', reason: 'tool_use' },
        ],
        [{ type: 'tool_call', id: 'r2', name: 'Read', input: {} }, { type: 'stop', reason: 'tool_use' }],
        textThenStop('second part'),
      ])
      const { tool } = createTestAgent({ store, provider })
      const text = await tool.execute({ prompt: 'go' }, makeCtx(makeTurn(session)))
      expect(text).toBe('first part\n\nsecond part')
    } finally {
      spy.mockRestore()
    }
  })

  test("outputMode 'all_messages' stays within the result bound", async () => {
    const original = catalogModule.getAgentDefinition
    const spy = spyOn(catalogModule, 'getAgentDefinition').mockImplementation((id, cwd) =>
      id === 'general' ? { ...generalAgent, outputMode: 'all_messages' } : original(id, cwd),
    )
    try {
      const store = createMemoryStore()
      const session = makeSession()
      await store.createSession(session)
      const provider = createFakeProvider([
        [
          { type: 'text_delta', text: 'a'.repeat(RESULT_BOUND) },
          { type: 'tool_call', id: 'r1', name: 'Read', input: {} },
          { type: 'stop', reason: 'tool_use' },
        ],
        textThenStop('tail'),
      ])
      const { tool } = createTestAgent({ store, provider })
      const text = await tool.execute({ prompt: 'go' }, makeCtx(makeTurn(session)))
      expect(text).toBe('a'.repeat(RESULT_BOUND))
    } finally {
      spy.mockRestore()
    }
  })

  test('compactContext overlays the parent compact policy on the child engine', async () => {
    const original = catalogModule.getAgentDefinition
    const defSpy = spyOn(catalogModule, 'getAgentDefinition').mockImplementation((id, cwd) =>
      id === 'general'
        ? { ...generalAgent, compactContext: { protectLastMessages: 4, llmSummarize: true } }
        : original(id, cwd),
    )
    const realCreate = engineModule.createSessionEngine
    const seen: CompactPolicy[] = []
    const engineSpy = spyOn(engineModule, 'createSessionEngine').mockImplementation((opts) => {
      seen.push(opts.compact)
      return realCreate(opts)
    })
    try {
      const store = createMemoryStore()
      const session = makeSession()
      await store.createSession(session)
      const { tool } = createTestAgent({ store, provider: createFakeProvider([textThenStop('ok')]) })
      await tool.execute({ prompt: 'go' }, makeCtx(makeTurn(session)))
      await tool.execute({ prompt: 'go', subagent: 'file-finder' }, makeCtx(makeTurn(session)))
      expect(seen).toHaveLength(2)
      expect(seen[0]).toEqual({ ...defaultCompact(), protectLastMessages: 4, llmSummarize: true })
      expect(seen[1]).toEqual(defaultCompact())
    } finally {
      defSpy.mockRestore()
      engineSpy.mockRestore()
    }
  })
})

