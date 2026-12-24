import { saveToolResults } from '../loop/save-tool-results'
import { classifyToolOutcome } from '../loop/tool-outcome'
import { createSessionEngine } from '../loop/session-engine'
import { openRavenclawLog, wrapSessionEngineLog } from '../log'
import { formatSettledOutput } from '../loop/format-output'
import { ABORTED_TEXT, INCOMPLETE_TEXT, PERSIST_FAILED_TEXT, makeToolMessage } from '../loop/pairing'
import { isAbortError } from '../loop/abort'
import { getAgentDefinition } from '../agent/catalog'
import { loadDiskAgents } from '../agent/load'
import { rootAgent } from '../agent/root'
import { decidePermission } from '../permissions/pipeline'
import { loadPermissionRules } from '../permissions/rules'
import { turnTrust } from '../trust'
import {
  addTokenUsage,
  allAssistantText,
  boundChildResult,
  buildChildPreamble,
  canSpawnNested,
  CHILD_RESULT_CHAR_BOUND,
  childCompactPolicy,
  childSystemParts,
  filterChildTools,
  lastAssistantText,
  resolveChildModel,
} from '../agent/definition'
import { getModelProfile } from '../cost/models'
import type { ModelResolver } from '../model/resolve'
import { PersistError } from '../types'
import type {
  AgentDefinition,
  CompactPolicy,
  Message,
  ModelProfile,
  Provider,
  RoundEnd,
  SessionEngine,
  SessionEngineOptions,
  SessionJob,
  SessionRecord,
  SessionStore,
  StreamEvent,
  SystemPart,
  Tool,
  ToolContext,
  Turn,
} from '../types'
import type { PermissionHook } from '../permissions/hooks'
import { parseWithSchema } from '../tools/parse'
import { takeChildOutput } from '../tools/set-output'
import { isTurnAlwaysTool } from '../tools/skill'
import { prepareChildWorktree, type IsolationMode, type WorktreeCleanupReport } from './worktree'
import { createFileHistory } from '../session/file-history'
import { MAX_PARALLEL_CHILDREN } from '../tasks/mailbox'
import { createAgentBudget } from './agent-budget'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ravenclawHome } from '../home'

export { MAX_PARALLEL_CHILDREN }

/** Default for `maxAgentDepth`: root=0 spawns 1, depth 1 spawns 2, depth 2 cannot. */
export const DEFAULT_MAX_AGENT_DEPTH = 2

/** Round cap when neither `childMaxRounds` nor the definition sets one (config default). */
const DEFAULT_CHILD_MAX_ROUNDS = 30

export interface AgentChildInput {
  prompt: string
  context?: string
  description?: string
  subagent?: string
  isolation?: IsolationMode
  command?: string
  run_in_background?: boolean
}

export interface AgentInput extends AgentChildInput {
  agents?: AgentChildInput[]
}

export type AgentActivityStatus = 'running' | 'completed' | 'stopped' | 'failed'
type ChildCompletion = { result: string; status: Exclude<AgentActivityStatus, 'running'> }

export type AgentActivityEvent = { id: string } & (
  | { type: 'started'; parentId: string; agent: string; prompt: string; description?: string; taskId?: string }
  | { type: 'stream'; event: StreamEvent }
  | { type: 'finished'; status: Exclude<AgentActivityStatus, 'running'>; result?: string }
)

const childInputProperties = {
  prompt: { type: 'string', minLength: 1 },
  context: { type: 'string' },
  description: { type: 'string' },
  subagent: { type: 'string', minLength: 1 },
  isolation: { type: 'string', enum: ['none', 'worktree'] },
  command: { type: 'string', minLength: 1 },
  run_in_background: { type: 'boolean' },
}

const childInputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: childInputProperties,
}

const inputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: {
    ...childInputProperties,
    agents: {
      type: 'array',
      items: childInputSchema,
    },
  },
}

export function createAgentTool(opts: {
  store: SessionStore
  provider: Provider
  tools: Tool[]
  compact: CompactPolicy
  model: ModelProfile
  askUser: SessionEngineOptions['askUser']
  childMaxRounds?: number
  resolveProfile?: (id: string) => ModelProfile
  /** Routes the child model id to its provider + profile. Unset keeps the parent provider. */
  modelResolver?: ModelResolver
  /** BYOK pin for child specialists; used when the turn omits one. */
  specialistModel?: string
  system?: SystemPart[]
  hooks?: PermissionHook[]
  /** Deepest nesting level. Unset uses DEFAULT_MAX_AGENT_DEPTH. */
  maxAgentDepth?: number
  onAgentActivity?: (event: AgentActivityEvent) => void
}): Tool<AgentInput, string> {
  const maxAgentDepth = opts.maxAgentDepth ?? DEFAULT_MAX_AGENT_DEPTH
  // Per-instance: nested children get this same tool, so the whole root tree shares it.
  const budget = createAgentBudget(MAX_PARALLEL_CHILDREN)
  const tool: Tool<AgentInput, string> = {
    name: 'Agent',
    description:
      'Run a nested agent on an isolated sub-task. Optional subagent selects a catalog definition (default general). Optional agents[] runs several children in parallel. Optional run_in_background returns a task id immediately (TaskOutput/TaskStop). Child readFiles start empty; history is empty unless the definition includes it.',
    inputSchema,
    parse(input: unknown) {
      return parseWithSchema<AgentInput>(inputSchema, input)
    },
    isConcurrencySafe() {
      return false
    },
    isReadOnly() {
      return false
    },
    interruptBehavior() {
      return 'cancel'
    },
    async checkPermissions() {
      return { behavior: 'ask', message: 'Spawn a nested agent?', saveAs: 'session' }
    },
    async execute(input: AgentInput, ctx: ToolContext) {
      if (ctx.signal.aborted) return ABORTED_TEXT
      // Children at the cap do not get this tool; guard anyway.
      if ((ctx.turn.agentDepth ?? 0) >= maxAgentDepth) {
        return `Agent failed: max agent depth ${maxAgentDepth} reached`
      }

      const batch = input.agents
      const background = input.run_in_background === true
      // A nested child's task registry and mailbox die with it; only the root owns background work.
      if (
        (ctx.turn.agentDepth ?? 0) > 0 &&
        (background || (batch ?? []).some((child) => child.run_in_background === true))
      ) {
        return 'Agent failed: background agents are root-only'
      }
      if (background && batch !== undefined && batch.length > 0) {
        return 'Agent failed: agents[] cannot run in the background'
      }

      const isBatch = batch !== undefined && batch.length > 0
      const slots = isBatch ? batch.length : 1
      if (!budget.tryReserve(slots)) {
        return `Agent failed: at most ${MAX_PARALLEL_CHILDREN} concurrent agents (${budget.running} running)`
      }
      const graph: AgentGraph = { self: tool, maxAgentDepth }
      if (background && ctx.tasks && !isBatch) {
        // The background child holds its slot until it settles.
        try {
          return startBackgroundAgent(input, ctx, opts, graph, () => budget.release(1))
        } catch (error) {
          budget.release(1)
          throw error
        }
      }
      try {
        const runOne = (childInput: AgentChildInput) => spawnChild(childInput, ctx, opts, graph)
        if (isBatch) {
          const settled = await Promise.allSettled(batch.map((child) => runOne(child)))
          return formatParallelResults(batch, settled)
        }
        return await runOne(input)
      } finally {
        budget.release(slots)
      }
    },
  }
  return tool
}

type AgentToolOpts = Parameters<typeof createAgentTool>[0]

/** The root-built Agent tool (handed to nested children) and the depth cap. */
interface AgentGraph {
  self: Tool<AgentInput, string>
  maxAgentDepth: number
}

/** Edges of the calling agent: root uses rootAgent plus disk agents; a child uses its definition. */
function spawnableFrom(turn: Turn, projectCwd: string): Set<string> {
  if (turn.agentId === undefined) {
    return new Set([
      ...rootAgent.spawnableAgents,
      ...loadDiskAgents(projectCwd).map((agent) => agent.id),
    ])
  }
  return new Set(getAgentDefinition(turn.agentId, projectCwd)?.spawnableAgents ?? [])
}

async function spawnChild(
  input: AgentChildInput,
  ctx: ToolContext,
  opts: AgentToolOpts,
  graph: AgentGraph,
  childSessionId = crypto.randomUUID(),
  taskId?: string,
): Promise<string> {
  let completion: ChildCompletion | undefined
  const emit: typeof opts.onAgentActivity = opts.onAgentActivity && ((event) => {
    try {
      opts.onAgentActivity?.(event)
    } catch {
      // Host observers must not interrupt child execution.
    }
  })
  emit?.({
    type: 'started', id: childSessionId, parentId: ctx.turn.sessionId,
    agent: input.subagent ?? 'general', prompt: input.prompt,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
  })
  try {
    completion = await runChild(input, ctx, opts, graph, childSessionId, taskId,
      emit && ((event) => emit({ type: 'stream', id: childSessionId, event })))
    return completion.result
  } finally {
    emit?.({ type: 'finished', id: childSessionId,
      status: ctx.signal.aborted ? 'stopped' : completion?.status ?? 'failed',
      ...(completion ? { result: completion.result } : {}) })
  }
}

async function runChild(
  input: AgentChildInput,
  ctx: ToolContext,
  opts: AgentToolOpts,
  graph: AgentGraph,
  childSessionId: string,
  taskId: string | undefined,
  observe?: (event: StreamEvent) => void,
): Promise<ChildCompletion> {
  const projectCwd = ctx.turn.projectCwd ?? ctx.turn.cwd
  const trust = turnTrust(ctx.turn)
  const targetId = input.subagent ?? 'general'
  if (!spawnableFrom(ctx.turn, projectCwd).has(targetId)) {
    return { result: `Subagent '${targetId}' is not spawnable`, status: 'failed' }
  }

  const definition = getAgentDefinition(targetId, projectCwd)
  if (!definition) return { result: `Unknown subagent: ${input.subagent}`, status: 'failed' }
  const childDepth = (ctx.turn.agentDepth ?? 0) + 1

  const maxRounds =
    opts.childMaxRounds !== undefined && definition.maxRounds !== undefined
      ? Math.min(opts.childMaxRounds, definition.maxRounds)
      : (opts.childMaxRounds ?? definition.maxRounds ?? DEFAULT_CHILD_MAX_ROUNDS)
  const now = Date.now()
  const specialistModel = ctx.turn.specialistModel ?? opts.specialistModel
  const childModel = resolveChildModel(
    {
      model: ctx.turn.model,
      funding: ctx.turn.funding,
      ...(specialistModel !== undefined ? { specialistModel } : {}),
    },
    definition,
  )
  let childProvider = opts.provider
  let childProfile: ModelProfile
  if (opts.modelResolver !== undefined) {
    const resolved = opts.modelResolver.resolve(childModel)
    if (!resolved.ok) return { result: `Agent failed: ${resolved.error}`, status: 'failed' }
    childProvider = resolved.provider
    childProfile = resolved.profile
  } else {
    childProfile =
      childModel === opts.model.id ? opts.model : (opts.resolveProfile ?? getModelProfile)(childModel)
  }
  const childSession = buildChildSession(
    ctx.turn,
    childModel,
    now,
    input.description,
    childSessionId,
  )
  const isolated = prepareChildWorktree(
    ctx.turn.cwd,
    childSession.id,
    input.isolation ?? 'none',
    await loadParentJob(ctx, opts.store),
    trust,
  )
  // The caller asked for a separate copy, so the child must not work on the shared files instead.
  if (isolated.refused !== undefined) {
    return { result: `Agent failed: no worktree for isolation: ${isolated.refused}`, status: 'failed' }
  }
  const userMessage = buildChildUserMessage(input, definition, now)
  const preambleMessages = buildChildPreamble(definition, ctx.turn.messages)
  const preambleIds = new Set(preambleMessages.map((message) => message.id))
  const parentCwd = childSession.cwd

  const childAbort = new AbortController()
  const unlink = linkAbort(ctx.signal, childAbort)
  const childTurn = buildChildTurn(
    childSession,
    [...preambleMessages, userMessage],
    childAbort,
    maxRounds,
    ctx.turn,
    { agentId: definition.id, agentDepth: childDepth },
  )
  // Worktree path is live-only. session.cwd stays the parent so resume
  // still has a real directory after cleanup removes the worktree.
  childTurn.cwd = isolated.cwd
  childTurn.projectCwd = projectCwd
  childTurn.projectTrust = trust
  const basePool = filterChildTools(opts.tools, definition)
  const childPool = canSpawnNested(definition, childDepth, graph.maxAgentDepth)
    ? [...basePool, graph.self as Tool]
    : basePool
  const childTools = bindChildTurnFields(filterChildPool(childPool, childTurn), {
    cwd: isolated.cwd,
    projectCwd,
    agentId: definition.id,
    agentDepth: childDepth,
    skillAllowedTools: ctx.turn.skillAllowedTools,
    unlockedToolNames: ctx.turn.unlockedToolNames,
  })
  let engine: SessionEngine | undefined
  let result = INCOMPLETE_TEXT
  let status: ChildCompletion['status'] = 'failed'
  let report: WorktreeCleanupReport | undefined
  let persistError: PersistError | undefined

  try {
    await opts.store.createSession(childSession)
    if (isolated.job) {
      childSession.job = isolated.job
      await opts.store.upsertSession(childSession)
    }

    const shared = taskId === undefined && isolated.cwd === parentCwd ? ctx.sharedVerification : undefined
    const oneShot = await maybeRunCommandRunner(input, definition, childTools, childTurn, ctx, opts, observe, shared)
    if (oneShot?.done) {
      result = oneShot.text
      status = oneShot.ok ? 'completed' : 'failed'
    } else {
      if (oneShot && !oneShot.done) appendCommandOutput(userMessage, oneShot.text)

      const userPayload = userText(userMessage)

      const engineOpts: SessionEngineOptions = {
        session: childSession,
        messages: preambleMessages,
        provider: childProvider,
        store: opts.store,
        tools: childTools,
        compact: childCompactPolicy(opts.compact, definition),
        model: childProfile,
        maxRounds,
        askUser: opts.askUser,
        bare: true,
        projectTrust: trust,
      }
      if (ctx.instructionFiles !== undefined) engineOpts.instructionFiles = ctx.instructionFiles
      if (ctx.turn.interactiveDontAsk) engineOpts.interactiveDontAsk = true
      const system = childSystemParts(definition, opts.system)
      if (system !== undefined) engineOpts.system = system
      if (opts.hooks !== undefined) engineOpts.hooks = opts.hooks
      if (shared) engineOpts.sharedVerification = shared
      if (ctx.fileHistory && isolated.cwd === parentCwd) {
        engineOpts.fileHistory = ctx.fileHistory
        engineOpts.fileHistoryOwnsTurn = false
      }
      if (ctx.turn.terminalBackend !== undefined) {
        engineOpts.terminalBackend = ctx.turn.terminalBackend
      }
      engine = wrapSessionEngineLog(await createSessionEngine(engineOpts), openRavenclawLog(), {
        closeLog: false,
      })
      const unregister = ctx.registerChildEngine?.(engine)
      if (taskId !== undefined) ctx.tasks?.attachEngine(taskId, engine)
      const unlinkEngine = linkEngineAbort(ctx.signal, engine)
      try {
        const end = await drainLoop(engine.submitMessage(userPayload), observe)
        syncChildFromEngine(childSession, childTurn, engine, parentCwd)
        const loaded = await opts.store.loadSession(childSession.id).catch(() => undefined)
        if (loaded) childTurn.messages = loaded.messages
        await persistChildSession(opts.store, childSession, childTurn)
        result = childResult(
          end,
          childOutput(definition, childTurn.messages, preambleIds),
          ctx.signal,
          childSession.id,
        )
        status = end.reason === 'completed' ? 'completed'
          : end.reason === 'aborted' || end.reason === 'cancelled' || end.reason === 'hook_stopped' ? 'stopped' : 'failed'
      } finally {
        unlinkEngine()
        await engine.close({ releaseLock: false }).catch(() => undefined)
        unregister?.()
      }
    }
  } catch (error) {
    if (engine) syncChildFromEngine(childSession, childTurn, engine, parentCwd)
    childSession.cwd = parentCwd
    await persistChildSession(opts.store, childSession, childTurn).catch(() => undefined)
    if (error instanceof PersistError) persistError = error
    else if (isAbortError(error) || ctx.signal.aborted || childAbort.signal.aborted) {
      result = ABORTED_TEXT
      status = 'stopped'
    } else {
      const structured = takeChildOutput(childSession.id)
      if (structured !== undefined) result = boundChildResult(structured)
      else {
        const loaded = await opts.store.loadSession(childSession.id).catch(() => undefined)
        const text = childOutput(definition, loaded?.messages ?? childTurn.messages, preambleIds)
        result = text ? boundChildResult(text) : INCOMPLETE_TEXT
      }
    }
  } finally {
    ctx.turn.usage = addTokenUsage(
      ctx.turn.usage,
      engine ? engine.session.usage : childTurn.usage,
    )
    unlink()
    report = isolated.cleanup()
  }
  if (persistError) throw isolated.created ? withKeptWork(persistError, report) : persistError
  if (isolated.created && report) result = appendWorktreeLine(result, report)
  return { result, status }
}

function withKeptWork(error: PersistError, report: WorktreeCleanupReport): PersistError {
  const kept = [
    ...(report.commits ?? []).map((row) =>
      row.branch !== undefined ? `child commits kept on branch ${row.branch}` : `child commits kept at ${row.head}`),
    ...(report.leftBehind && report.leftBehind.refs.length > 0
      ? [`commits the child left behind saved as ${report.leftBehind.refs.join(', ')}`]
      : []),
    ...(!report.pruned ? [`child worktree kept at ${report.path}`] : []),
  ]
  if (kept.length === 0) return error
  const described = new PersistError(error.code, `${error.message}; ${kept.join('; ')}`)
  described.cause = error
  return described
}

function appendWorktreeLine(body: string, report: WorktreeCleanupReport): string {
  const line = JSON.stringify({ worktree: report })
  const bound = boundChildResult(body)
  if (bound.length + 1 + line.length <= CHILD_RESULT_CHAR_BOUND) {
    return `${bound}\n${line}`
  }
  const room = Math.max(0, CHILD_RESULT_CHAR_BOUND - line.length - 1)
  return `${bound.slice(0, room)}\n${line}`
}

function startBackgroundAgent(
  input: AgentChildInput,
  ctx: ToolContext,
  opts: AgentToolOpts,
  graph: AgentGraph,
  releaseSlot: () => void,
): string {
  const tasks = ctx.tasks
  if (!tasks) return 'background agent failed: no task registry'
  mkdirSync(join(ravenclawHome(), 'tasks'), { recursive: true })
  const outputFile = join(ravenclawHome(), 'tasks', `${crypto.randomUUID()}.log`)
  writeFileSync(outputFile, '', 'utf8')
  const abort = new AbortController()
  const task = tasks.register({
    type: 'agent',
    command: input.prompt,
    description: input.description ?? input.prompt,
    outputFile,
    kill: () => {
      if (!abort.signal.aborted) abort.abort()
    },
  })
  const childSessionId = crypto.randomUUID()
  const childHistory = createFileHistory(`bg_${task.id}`)
  childHistory.beginTurn()
  const bgCtx: ToolContext = { ...ctx, signal: abort.signal, fileHistory: childHistory }
  void spawnChild(
    { ...input, run_in_background: false },
    bgCtx,
    opts,
    graph,
    childSessionId,
    task.id,
  ).then(
    async (text) => {
      try {
        writeFileSync(outputFile, text, 'utf8')
      } catch {
        // keep empty log if the final write fails
      }
      try {
        await opts.store.enqueueAgentMail(
          ctx.turn.sessionId,
          `subagent finished (${task.id}):\n` + text.slice(0, 4000),
        )
      } catch {
        // mailbox is best-effort; still mark the task complete
      }
      tasks.complete(task.id, 0)
    },
    () => {
      tasks.complete(task.id, 1)
    },
  ).finally(() => {
    childHistory.endTurn()
    releaseSlot()
  })
  return JSON.stringify({ status: 'dispatched', taskId: task.id, childSessionId })
}

function formatParallelResults(
  agents: AgentChildInput[],
  settled: PromiseSettledResult<string>[],
): string {
  return settled
    .map((row, index) => {
      const name = agents[index]?.subagent ?? 'general'
      const text = row.status === 'fulfilled' ? row.value : settledReason(row.reason)
      return `## ${index + 1} (${name})\n${text}`
    })
    .join('\n\n')
}

function settledReason(reason: unknown): string {
  if (reason instanceof Error) return reason.message
  return String(reason)
}

async function loadParentJob(
  ctx: ToolContext,
  store: SessionStore,
): Promise<SessionJob | undefined> {
  if (ctx.session?.job) return ctx.session.job
  const loader = ctx.store ?? store
  try {
    return (await loader.loadSession(ctx.turn.sessionId)).session.job
  } catch {
    return undefined
  }
}

function buildChildSession(
  parent: Turn,
  model: string,
  now: number,
  title?: string,
  id?: string,
): SessionRecord {
  const session: SessionRecord = {
    id: id ?? crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
    cwd: parent.cwd,
    model,
    permissionMode: parent.permissionMode,
    compactGeneration: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    parentSessionId: parent.sessionId,
    funding: parent.funding,
  }
  if (parent.prePlanMode !== undefined) session.prePlanMode = parent.prePlanMode
  if (title !== undefined) session.title = title
  return session
}

function buildChildUserMessage(
  input: AgentInput,
  definition: { id: string },
  now: number,
): Extract<Message, { role: 'user' }> {
  return {
    id: crypto.randomUUID(),
    role: 'user',
    blocks: [{ type: 'text', text: formatChildPrompt(input, definition) }],
    createdAt: now,
  }
}

function formatChildPrompt(input: AgentInput, definition: { id: string }): string {
  const body =
    input.context === undefined || input.context.length === 0
      ? input.prompt
      : `${input.prompt}\n\n${input.context}`
  if (definition.id !== 'file-finder') return body
  return `Reply with at most 20 lines of: path — reason\n\n${body}`
}

function buildChildTurn(
  session: SessionRecord,
  messages: Message[],
  abort: AbortController,
  maxRounds: number,
  parent: Turn,
  agent: { agentId: string; agentDepth: number },
): Turn {
  const turn: Turn = {
    id: crypto.randomUUID(),
    sessionId: session.id,
    messages,
    round: 0,
    maxRounds,
    graceUsed: false,
    abort,
    permissionMode: session.permissionMode,
    usage: { ...session.usage },
    compactGeneration: 0,
    funding: session.funding,
    cwd: session.cwd,
    model: session.model,
    readFiles: new Set(),
    readFileMtimes: new Map(),
    agentId: agent.agentId,
    agentDepth: agent.agentDepth,
  }
  if (parent.terminalBackend !== undefined) turn.terminalBackend = parent.terminalBackend
  if (session.prePlanMode !== undefined) turn.prePlanMode = session.prePlanMode
  if (parent.specialistModel !== undefined) turn.specialistModel = parent.specialistModel
  if (parent.skillAllowedTools !== undefined) {
    turn.skillAllowedTools = [...parent.skillAllowedTools]
  }
  if (parent.unlockedToolNames !== undefined) {
    turn.unlockedToolNames = [...parent.unlockedToolNames]
  }
  return turn
}

/** Skill jail only. Keep isEnabled-false deferred tools so ToolCall can unwrap them. */
function filterChildPool(pool: Tool[], turn: Turn): Tool[] {
  if (turn.skillAllowedTools === undefined) return pool
  const allow = new Set(turn.skillAllowedTools)
  return pool.filter((tool) => allow.has(tool.name) || isTurnAlwaysTool(tool.name))
}

function linkAbort(parent: AbortSignal, child: AbortController): () => void {
  if (parent.aborted) {
    if (!child.signal.aborted) child.abort(parent.reason)
    return () => {}
  }
  const onAbort = () => {
    if (!child.signal.aborted) child.abort(parent.reason)
  }
  parent.addEventListener('abort', onAbort)
  return () => parent.removeEventListener('abort', onAbort)
}

function linkEngineAbort(parent: AbortSignal, engine: SessionEngine): () => void {
  if (parent.aborted) {
    engine.abort()
    return () => {}
  }
  const onAbort = () => engine.abort()
  parent.addEventListener('abort', onAbort)
  return () => parent.removeEventListener('abort', onAbort)
}

function userText(message: Extract<Message, { role: 'user' }>): string {
  const block = message.blocks[0]
  return block && block.type === 'text' ? block.text : ''
}

function syncChildFromEngine(
  session: SessionRecord,
  turn: Turn,
  engine: SessionEngine,
  parentCwd: string,
): void {
  session.usage = engine.session.usage
  session.compactGeneration = engine.session.compactGeneration
  session.permissionMode = engine.session.permissionMode
  if (engine.session.prePlanMode !== undefined) session.prePlanMode = engine.session.prePlanMode
  else if (session.prePlanMode !== undefined) delete session.prePlanMode
  session.cwd = parentCwd
  session.updatedAt = Date.now()
  turn.usage = engine.session.usage
  turn.compactGeneration = engine.session.compactGeneration
  turn.permissionMode = engine.session.permissionMode
  if (engine.session.prePlanMode !== undefined) turn.prePlanMode = engine.session.prePlanMode
}

function bindChildTurnFields(
  tools: Tool[],
  live: {
    cwd: string
    projectCwd: string
    agentId: string
    agentDepth: number
    skillAllowedTools: string[] | undefined
    unlockedToolNames: string[] | undefined
  },
): Tool[] {
  const stamp = (turn: Turn) => {
    turn.cwd = live.cwd
    turn.projectCwd = live.projectCwd
    // The child engine builds its own turns; stamp the graph position here.
    turn.agentId = live.agentId
    turn.agentDepth = live.agentDepth
    if (live.skillAllowedTools !== undefined && turn.skillAllowedTools === undefined) {
      turn.skillAllowedTools = [...live.skillAllowedTools]
    }
    if (live.unlockedToolNames !== undefined && turn.unlockedToolNames === undefined) {
      turn.unlockedToolNames = [...live.unlockedToolNames]
    }
  }
  return tools.map((tool) => {
    const bound: Tool = {
      ...tool,
      async checkPermissions(input, ctx) {
        stamp(ctx.turn)
        return tool.checkPermissions(input, ctx)
      },
      async execute(input, ctx) {
        stamp(ctx.turn)
        return tool.execute(input, ctx)
      },
    }
    if (tool.isEnabled) {
      bound.isEnabled = (ctx) => {
        stamp(ctx.turn)
        return tool.isEnabled!(ctx)
      }
    }
    return bound
  })
}

async function drainLoop(
  gen: AsyncGenerator<StreamEvent, RoundEnd>,
  observe?: (event: StreamEvent) => void,
): Promise<RoundEnd> {
  while (true) {
    const next = await gen.next()
    if (next.done) return next.value
    observe?.(next.value)
  }
}

async function persistChildSession(
  store: SessionStore,
  session: SessionRecord,
  turn: Turn,
): Promise<void> {
  session.usage = turn.usage
  session.compactGeneration = turn.compactGeneration
  session.permissionMode = turn.permissionMode
  if (turn.prePlanMode !== undefined) session.prePlanMode = turn.prePlanMode
  else if (session.prePlanMode !== undefined) delete session.prePlanMode
  session.updatedAt = Date.now()
  await store.upsertSession(session)
}

/** last_message: final assistant text. all_messages: every child-authored assistant text. */
function childOutput(
  definition: Pick<AgentDefinition, 'outputMode'>,
  messages: Message[],
  preambleIds: Set<string>,
): string {
  if (definition.outputMode !== 'all_messages') return lastAssistantText(messages)
  return allAssistantText(messages.filter((message) => !preambleIds.has(message.id)))
}

function childResult(
  end: RoundEnd,
  text: string,
  parentSignal: AbortSignal,
  childSessionId: string,
): string {
  if (end.reason === 'aborted' || parentSignal.aborted) return ABORTED_TEXT
  const structured = takeChildOutput(childSessionId)
  if (structured !== undefined) return boundChildResult(structured)
  if (
    !text &&
    (end.reason === 'model_error' ||
      end.reason === 'persist_failed' ||
      end.reason === 'results_persist_failed')
  ) {
    return INCOMPLETE_TEXT
  }
  return boundChildResult(text)
}

const COMMAND_RUNNER_ONESHOT_LIMIT = 2000

async function maybeRunCommandRunner(
  input: AgentInput,
  definition: { id: string },
  childTools: Tool[],
  childTurn: Turn,
  ctx: ToolContext,
  opts: { store: SessionStore; hooks?: PermissionHook[] },
  observe?: (event: StreamEvent) => void,
  shared?: ToolContext['sharedVerification'],
): Promise<{ done: true; text: string; ok: boolean } | { done: false; text: string } | undefined> {
  if (definition.id !== 'command-runner') return undefined
  const command = resolveCommand(input)
  if (command === undefined) return undefined
  const bash = childTools.find((tool) => tool.name === 'Bash')
  if (!bash) return undefined

  const parsed = bash.parse({ command })
  const value = commandInput(parsed, command)
  const rules = await loadPermissionRules({
    cwd: childTurn.projectCwd ?? childTurn.cwd,
    trust: turnTrust(childTurn),
    store: opts.store,
    sessionId: childTurn.sessionId,
  })
  const decision = await decidePermission({
    tool: bash,
    name: 'Bash',
    input: value,
    ctx: { turn: childTurn, signal: ctx.signal, onProgress: ctx.onProgress },
    mode: childTurn.permissionMode,
    rules,
    ...(opts.hooks !== undefined ? { hooks: opts.hooks } : {}),
  })
  if (decision.behavior === 'deny') {
    return { done: true, text: decision.message, ok: false }
  }
  if (decision.behavior === 'ask') return undefined

  const toolUseId = crypto.randomUUID()
  const asst: Extract<Message, { role: 'assistant' }> = {
    id: crypto.randomUUID(),
    role: 'assistant',
    blocks: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: value }],
    createdAt: Date.now(),
  }
  try {
    await opts.store.persistToolCalls(childTurn.sessionId, asst)
  } catch {
    return { done: true, text: PERSIST_FAILED_TEXT, ok: false }
  }

  observe?.({ type: 'tool_call', id: toolUseId, name: 'Bash', input: value })
  const output = await bash.execute(value, {
    turn: childTurn,
    signal: childTurn.abort.signal,
    onProgress: observe ? (text) => {
      ctx.onProgress(text)
      observe({ type: 'tool_progress', id: toolUseId, text })
    } : ctx.onProgress,
  })
  const formatted = formatSettledOutput(bash, output)
  const text = formatted.content
  const outcome = classifyToolOutcome('Bash', value, output, childTurn.abort.signal)
  shared?.record('Bash', value, outcome)
  const { ok } = outcome
  observe?.({ type: 'tool_result', id: toolUseId, result: { toolUseId, ok, ...formatted } })
  try {
    await saveToolResults(opts.store, childTurn.sessionId, [makeToolMessage(toolUseId, ok, text)])
  } catch {
    // pairing is best-effort once the one-shot has returned
  }
  if (text.length < COMMAND_RUNNER_ONESHOT_LIMIT) {
    return { done: true, text: boundChildResult(text), ok }
  }
  return { done: false, text }
}

function resolveCommand(input: AgentInput): string | undefined {
  if (input.command !== undefined && input.command.length > 0) return input.command
  const prompt = input.prompt.trim()
  if (looksLikeCommand(prompt)) return prompt
  return undefined
}

function looksLikeCommand(prompt: string): boolean {
  if (!prompt || /[\n?]/.test(prompt)) return false
  if (
    /^(please|could you|can you|find|search|look|list|show|help|write|edit|read|explain)\b/i.test(
      prompt,
    )
  ) {
    return false
  }
  if (/^(run|do)\s+[a-z][a-z\s]+$/i.test(prompt) && !/[|&><;]/.test(prompt)) return false
  if (
    /^(ls|git|npm|npx|bun|pnpm|yarn|cat|echo|pwd|cd|mkdir|rm|cp|mv|chmod|grep|find|curl|wget|python3?|node|cargo|make|go|docker|kubectl)\b/.test(
      prompt,
    )
  ) {
    return true
  }
  if (/^[./~]/.test(prompt)) return true
  return /[|&><;]/.test(prompt)
}

function appendCommandOutput(user: Extract<Message, { role: 'user' }>, output: string): void {
  const block = user.blocks[0]
  if (block && block.type === 'text') {
    block.text += `\n\nCommand output:\n${output}`
  }
}

function commandInput(
  parsed: { ok: true; value: unknown } | { ok: false; message: string },
  command: string,
): unknown {
  if (
    parsed.ok &&
    typeof parsed.value === 'object' &&
    parsed.value !== null &&
    'command' in parsed.value &&
    typeof (parsed.value as { command: unknown }).command === 'string'
  ) {
    return parsed.value
  }
  return { command }
}

