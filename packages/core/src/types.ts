import type { PendingAsk, PendingAskAnswer } from './session/pending-asks'
import type { ResearchModelAttempt, ResearchToolResult, ResearchTurnObserver } from './research/types'

export type ApiMode = 'openai_compat' | 'anthropic_messages' | 'openai_responses'
export type SystemTier = 'stable' | 'context' | 'volatile'

export interface SystemPart {
  tier: SystemTier
  text: string
  cacheBreakpoint?: boolean
}

export interface ModelProfile {
  id: string
  contextWindow: number
  reserveOutputTokens: number // min(20_000, floor(0.10 * contextWindow))
  inputUsdPerMTok: number
  outputUsdPerMTok: number
  cacheReadUsdPerMTok: number
  cacheWriteUsdPerMTok: number
  supportsThinking: boolean
}

export interface ProviderRequest {
  model: string
  system: SystemPart[]
  messages: Message[]
  tools: Array<{ name: string; description: string; inputSchema: unknown }>
  maxTokens: number
}

/** Set on a finished call whose arguments are not a JSON object. The call must not run. */
export interface ToolCallParseError {
  message: string
  /** The argument text as the model wrote it, at any length. */
  raw: string
}

export interface PendingToolCall {
  id: string
  name: string
  input: unknown
  parseError?: ToolCallParseError
}

export type ProviderChunk =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | OpenAIReasoningBlock
  | { type: 'tool_call'; id: string; name: string; input: unknown; parseError?: ToolCallParseError }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'stop'; reason: string | null }

export interface ProviderErrorLike {
  retryable: boolean
  status?: number
  bytes?: number
}

export interface Provider {
  readonly id: string
  readonly apiMode: ApiMode
  profile(model: string): ModelProfile
  stream(req: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderChunk>
}

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'dontAsk'
export type PermissionReason = 'rule' | 'mode' | 'safety' | 'user' | 'hook'
export type PermissionScope = 'session' | 'project' | 'user'
export type Funding = 'byok' | 'included' | 'chatgpt_plan'
export type PersistErrorCode = 'busy' | 'locked' | 'corrupt' | 'readonly' | 'unknown'
export type SessionLockHolderName = 'tui' | 'serve' | 'exec' | 'cron' | 'acp' | 'sdk' | 'slack' | 'discord'

export const SESSION_LOCK_TTL_MS = 120_000
export const SESSION_LOCK_RENEW_MS = 30_000

export interface TokenUsage {
  /** Prompt tokens outside the cache. The whole prompt is `input + cacheRead + cacheWrite`. */
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** Encrypted Responses API state for replay with tool results. */
export interface OpenAIReasoningBlock {
  type: 'openai_reasoning'
  id: string
  encryptedContent: string
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | OpenAIReasoningBlock
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'image'; mediaType: string; data: string }
  | {
      type: 'draft_pr'
      title: string
      body: string
      url?: string
      sha: string
      files: number
      plus: number
      minus: number
    }

/**
 * Marks a user row added while a turn ran, so it does not start a turn of its own.
 * `hint`: written by the harness. `steer`: typed by the user.
 */
export type MidTurnKind = 'hint' | 'steer'

/**
 * Where a restored note came from. For a file, `path` is absolute, `input` is the path the Read
 * was given, `mtimeMs` is the file's at that time, and `partial` marks a Read of some lines only.
 */
export type NoteSource =
  | { kind: 'file'; path: string; input: string; mtimeMs?: number; partial?: true }
  | { kind: 'skill'; name: string; path?: string }

export type UserOrToolBlock =
  /** `restored`: a note a compaction added. The next compaction replaces the row, and keeps what `source` allows. */
  | {
      type: 'text'
      text: string
      midTurn?: MidTurnKind
      restored?: true
      source?: NoteSource
      /** The summary a compaction put in place of older rows. It starts no turn. */
      summary?: true
      /** On the row of a summary: the last prompt, which the summary replaced as a row. Not part of the summary. */
      prompt?: true
      /** On a summary: the last checkpoint of the rows it stands for. */
      checkpoint?: JobCheckpoint
    }
  | { type: 'image'; mediaType: string; data: string }

export type Message =
  | {
      id: string
      role: 'user'
      blocks: UserOrToolBlock[]
      createdAt: number
    }
  | {
      id: string
      role: 'assistant'
      blocks: ContentBlock[]
      createdAt: number
      usage?: TokenUsage
      checkpoint?: JobCheckpoint
    }
  | {
      id: string
      role: 'tool'
      toolUseId: string
      ok: boolean
      blocks: UserOrToolBlock[]
      persistPath?: string
      createdAt: number
      /** mtimeMs of a successful Read, used to restore stale checks after crash. */
      readMtimeMs?: number
      /** Canonical target of an authorized external Read. */
      externalReadPath?: string
    }

export interface Turn {
  id: string
  sessionId: string
  messages: Message[]
  round: number
  maxRounds: number
  graceUsed: boolean
  abort: AbortController
  permissionMode: PermissionMode
  /** Enables supported external-file operations in local TUI dontAsk mode. */
  interactiveDontAsk?: boolean
  prePlanMode?: PermissionMode
  usage: TokenUsage
  compactGeneration: number
  funding: Funding
  cwd: string
  /** Terminal/workspace backend. Unset means local. Docker v1 is host fs + cwd jail. */
  terminalBackend?: 'local' | 'docker'
  /** Project root for permissions/skills. Unset means `cwd`. Isolated worktrees set this to the parent. */
  projectCwd?: string
  /** Decided once by the session. Unset means the project is not trusted. */
  projectTrust?: import('./trust').ProjectTrust
  /** Extra working roots for path checks (AddDir). Unset means cwd only. */
  additionalDirectories?: string[]
  model: string
  /** BYOK-only pin for child specialists. Included children ignore this. */
  specialistModel?: string
  readFiles: Set<string>
  /** mtimeMs at last successful Read, keyed by path. */
  readFileMtimes?: Map<string, number>
  skillAllowedTools?: string[]
  /** Realpaths of subdirectory AGENTS.md files already injected this session. */
  injectedAgentsDirs?: Set<string>
  /** MCP / plugin names selected via ToolSearch this turn. */
  unlockedToolNames?: string[]
  /** isEnabled snapshot for the wire prefix; later assembles look these up by name. */
  frozenToolNames?: string[]
  /** Same tool+args+result repeats this turn. Key is name + args + result text. */
  stallCounts?: Record<string, number>
  /** Calling agent definition id. Unset means root (edges from rootAgent + disk agents). */
  agentId?: string
  /** Nesting depth of this turn's agent. Unset means 0 (root). */
  agentDepth?: number
  /** Set by `SessionEngine.abort`. `cancel` → `{ reason: 'cancelled' }`; default interrupt → `aborted`. */
  cancelKind?: 'cancel' | 'interrupt'
}

export interface Round {
  index: number
  startedAt: number
  model: string
  toolCalls: Array<{ id: string; name: string; input: unknown }>
  toolResults: ToolResult[]
  end?: RoundEnd
}

export type StreamEvent =
  | { type: 'round_start'; round: number; turnId: string }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_progress'; id: string; text: string }
  | { type: 'tool_result'; id: string; result: ToolResult }
  /** `warning`: the user must see it, so hosts that hide progress show it too. */
  | { type: 'status'; message: string; level?: 'warning' }
  | { type: 'compact'; summary: string; generation: number }
  | {
      type: 'permission_ask'
      id: string
      tool: string
      input: unknown
      message: string
      saveAs?: PermissionScope
      allowOnce?: boolean
      childSessionId?: string
    }
  | { type: 'error'; message: string; recoverable: boolean }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'round_end'; end: RoundEnd }

export type SequencedStreamEvent = StreamEvent & { seq: number }

export type RoundEnd =
  | { reason: 'completed' }
  | { reason: 'completed_unverified' }
  | { reason: 'verification_failed' }
  | { reason: 'hook_stopped' }
  | { reason: 'max_rounds'; round: number }
  | { reason: 'tool_stalled' }
  | { reason: 'aborted' }
  | { reason: 'cancelled' }
  | { reason: 'context_full' }
  | { reason: 'model_error'; error: unknown }
  /** An unfinished rewind reset failed again. The prompt was neither run nor stored. */
  | { reason: 'rewind_pending'; error: string }
  | { reason: 'persist_failed'; error: unknown }
  | { reason: 'results_persist_failed'; error: unknown }

export interface Tool<I = unknown, O = unknown> {
  name: string
  description: string
  inputSchema: unknown
  isEnabled?(ctx: ToolContext): boolean
  parse(input: unknown): { ok: true; value: I } | { ok: false; message: string }
  isConcurrencySafe(input: I): boolean
  isReadOnly(input: I): boolean
  checkPermissions(input: I, ctx: ToolContext): Promise<PermissionDecision>
  execute(input: I, ctx: ToolContext): Promise<O>
  renderResult?(output: O): string
  interruptBehavior?(): 'cancel' | 'block'
}

export interface UserImage {
  mediaType: string
  data: string
}

export type TurnPolicy = 'steer' | 'queue'

export type UserSubmitInput =
  | string
  | {
      text?: string
      images?: UserImage[]
      turnPolicy?: TurnPolicy
    }

/** What a tool needs to do its own work: the turn, abort, progress, file history. */
export interface ToolHandsContext {
  turn: Turn
  signal: AbortSignal
  onProgress: (text: string) => void
  fileHistory?: import('./session/file-history').FileHistory
  /** Exact host files approved for this invocation. */
  externalFiles?: readonly ExternalFile[]
}

/** Session-graph state only orchestration tools (Agent, Task*, ...) should reach for. */
export interface ToolOrchestrationContext {
  sharedVerification: import('./loop/verification').Verification
  tasks: import('./tasks/registry').TaskRegistry
  store: SessionStore
  session: SessionRecord
  registerChildEngine(engine: SessionEngine): () => void
  instructionFiles: import('./config').InstructionFilesMode
}

export type ToolContext = ToolHandsContext & Partial<ToolOrchestrationContext>

export interface ToolResult {
  toolUseId: string
  ok: boolean
  content: string
  persistPath?: string
}

/**
 * `externalFiles` on an ask makes the approval one-time: "always" is not offered and no rule is saved.
 * It lists the files outside the workspace, and is empty for protected in-tree configuration.
 */
export type PermissionDecision =
  | { behavior: 'allow'; reason: PermissionReason; externalFiles?: readonly ExternalFile[] }
  | { behavior: 'deny'; reason: PermissionReason; message: string }
  | { behavior: 'ask'; message: string; saveAs?: PermissionScope; externalFiles?: readonly ExternalFile[] }

export type ExternalFile = { path: string; target: string }

export interface CompactPolicy {
  enabled: boolean
  autoCompactBuffer: number
  blockingBufferWhenManual: number
  protectLastMessages: number
  keepRecentFiles: number
  maxCharsPerRestoredFile: number
  maxCharsRestoredFilesTotal: number
  maxCharsPerRestoredSkill: number
  maxCharsRestoredSkillsTotal: number
  maxConsecutiveFailures: number
  llmSummarize: boolean
  cacheExpiryMs?: number
  cacheExpiryMinTokens?: number
  /** When set, compact LLM uses this instead of the live session provider. */
  auxProvider?: Provider
  auxModel?: ModelProfile
  /** True when `auxiliary.compact` was set. Missing provider then means mechanical. */
  auxConfigured?: boolean
}

export interface AgentDefinition {
  id: string
  displayName: string
  model?: string
  toolNames: string[]
  spawnableAgents: string[]
  systemPrompt?: string
  inheritParentSystemPrompt?: boolean
  includeMessageHistory: boolean
  /** Child round cap, applied under `childMaxRounds`. Unset: the ceiling alone. */
  maxRounds?: number
  /** Overlaid on the parent compact policy for this child's engine. */
  compactContext?: Partial<CompactPolicy>
  outputMode: 'last_message' | 'all_messages'
}

export type TodoStatus = 'pending' | 'in_progress' | 'done'

export interface TodoItem {
  id?: string
  text: string
  status: TodoStatus
}

export type SessionJob = {
  baseBranch: string
  shadowBranch: string
  baseCommitSha: string
  worktreePath: string
  prNumber?: number
  prUrl?: string
  pendingResetSha?: string
}

export type JobCheckpoint = {
  commitSha?: string
  todoSnapshot: TodoItem[]
  /** `unknown`: git could not be asked, because the project is not trusted. */
  dirty: boolean | 'unknown'
}

export interface SessionRecord {
  id: string
  createdAt: number
  updatedAt: number
  cwd: string
  model: string
  permissionMode: PermissionMode
  prePlanMode?: PermissionMode
  compactGeneration: number
  usage: TokenUsage
  title?: string
  parentSessionId?: string
  funding: Funding
  todos?: TodoItem[]
  job?: SessionJob
  jobAutoCommit?: boolean
  lastEnd?: RoundEnd
  jobError?: string
  followup?: string
  /** Active tip. Unset when the session has no active message. Store writes this; session upserts do not. */
  leafId?: string
}

export interface SessionListFilter {
  cwd?: string
  parentSessionId?: string | null
  limit?: number
}

export interface PermissionRule {
  id: string
  sessionId: string
  tool: string
  spec: unknown
  behavior: 'allow' | 'deny' | 'ask'
}

export class PersistError extends Error {
  readonly code: PersistErrorCode
  constructor(code: PersistErrorCode, message: string) {
    super(message)
    this.code = code
    this.name = 'PersistError'
  }
}

export class SessionLockError extends Error {
  readonly holderName?: string
  readonly expiresAt?: number
  constructor(message: string, info?: { holderName?: string; expiresAt?: number }) {
    super(message)
    this.name = 'SessionLockError'
    if (info?.holderName !== undefined) this.holderName = info.holderName
    if (info?.expiresAt !== undefined) this.expiresAt = info.expiresAt
  }
}

export function sessionLockedMessage(holderName: string | undefined, expiresAt: number): string {
  const who = holderName !== undefined && holderName !== '' ? holderName : 'another process'
  return `session locked by ${who} until ${new Date(expiresAt).toISOString()}`
}

export interface SessionBranchNode {
  message: Message
  parentId: string | null
}

export interface SessionStore {
  createSession(session: SessionRecord): Promise<void>
  upsertSession(session: SessionRecord): Promise<void>
  /** Non-repairing session-row write. Must not load or pair messages. */
  updateSessionTodos(sessionId: string, todos: TodoItem[]): Promise<void>
  /** Writes the title alone, since another process can have the session open. */
  updateSessionTitle(sessionId: string, title: string): Promise<void>
  appendStreamEvent(sessionId: string, event: StreamEvent): Promise<number>
  listStreamEventsAfter(sessionId: string, afterSeq: number): Promise<SequencedStreamEvent[]>
  lastStreamSeq(sessionId: string): Promise<number>
  listSessions(filter?: SessionListFilter): Promise<SessionRecord[]>
  /**
   * Unpaired tool_use gets an incomplete result in the returned messages. Nothing is
   * written unless `lockHolderId` is given: then the call throws SessionLockError when
   * that holder does not have the session lock, and otherwise saves the added results
   * in the same transaction as the read.
   */
  loadSession(
    sessionId: string,
    opts?: { lockHolderId?: string },
  ): Promise<{ session: SessionRecord; messages: Message[] }>
  /**
   * Active messages only. Must not repair unpaired tool_use or persist.
   */
  loadMessages?(sessionId: string): Promise<Message[]>
  /**
   * What each boundary of the session recorded, oldest first: the text of a compaction summary,
   * or 'rewind' or 'clear'.
   */
  listBoundaries(sessionId: string): Promise<string[]>
  /** Every active message id in the session. Order is not significant. */
  listActiveMessageIds(sessionId: string): Promise<string[]>
  /**
   * Active messages and their parents, ordered by createdAt then id. Leaves out the notes
   * compactions restored; a row after one names the row before it as its parent.
   * Does not attach parentId to the message, and does not write the leaf or active.
   */
  listBranchNodes(sessionId: string): Promise<SessionBranchNode[]>
  /**
   * Point the leaf at an active message in this session.
   * Does not change `active` or any parent. Returns the leaf path.
   */
  branchAt(sessionId: string, messageId: string): Promise<Message[]>
  /**
   * Deletes the session and its descendants in one write. Throws SessionLockError while
   * the session, an ancestor or a descendant has an unexpired lock.
   */
  deleteSession(sessionId: string): Promise<void>
  upsertPendingAsk(row: PendingAsk): Promise<void>
  listPendingAsks(sessionId: string): Promise<PendingAsk[]>
  getPendingAsk(callId: string): Promise<PendingAsk | undefined>
  deletePendingAsk(callId: string): Promise<void>
  persistUser(sessionId: string, message: Extract<Message, { role: 'user' }>): Promise<void>
  /**
   * Text-only assistant completions (no tool_use). Do not call for a tool-use round.
   */
  persistAssistant(sessionId: string, message: Extract<Message, { role: 'assistant' }>): Promise<void>
  /**
   * Persist-before-execute; this IS the durable write of the assistant row with tool_use.
   * Do not also call persistAssistant for the same row.
   */
  persistToolCalls(sessionId: string, message: Extract<Message, { role: 'assistant' }>): Promise<void>
  /** A real result takes the place of an incomplete one saved for the same call. */
  persistToolResults(sessionId: string, messages: Array<Extract<Message, { role: 'tool' }>>): Promise<void>
  setPermissionRules(sessionId: string, rules: PermissionRule[]): Promise<void>
  listPermissionRules(sessionId: string): Promise<PermissionRule[]>
  recordCompact(
    sessionId: string,
    generation: number,
    summary: string,
    inactivatedIds: string[],
  ): Promise<void>
  /**
   * Insert the summary (and assistant stub, when present) as a new root.
   * Reparent only `boundaryId`, or move the leaf when it is null.
   * Does not inactivate or unindex the prefix.
   * `dropIds` name rows after `boundaryId` to take off the path: they become inactive.
   */
  spliceCompactPath(
    sessionId: string,
    opts: {
      generation: number
      summaryText: string
      inserted: Message[]
      boundaryId: string | null
      dropIds?: string[]
    },
  ): Promise<void>
  /**
   * One write: inactivate ids (summary default 'rewind') when nonempty, then
   * upsert the session row. Throw leaves the pre-call row.
   */
  recordCompactAndUpsertSession(opts: {
    session: SessionRecord
    inactivatedIds: string[]
    generation: number
    summary?: string
  }): Promise<void>
  /**
   * One write: inactivate ids via recordCompact summary 'clear' when nonempty,
   * delete this session's pending_asks and stream_events, drain this id's mail,
   * upsert the already-wiped session row. Same id. Throw leaves the pre-call row.
   */
  clearConversation(opts: {
    session: SessionRecord
    inactivatedIds: string[]
    generation: number
  }): Promise<void>
  enqueueAgentMail(parentSessionId: string, text: string): Promise<void>
  peekAgentMail(parentSessionId: string): Promise<string[]>
  drainAgentMail(parentSessionId: string): Promise<string[]>
  acquireSessionLock(
    sessionId: string,
    opts: {
      holderId: string
      holderName: string
      ttlMs?: number
    },
  ): Promise<void>
  renewSessionLock(sessionId: string, holderId: string, ttlMs?: number): Promise<void>
  releaseSessionLock(sessionId: string, holderId: string): Promise<void>
  withWrite<T>(fn: () => Promise<T>): Promise<T>
  search?(
    query: string,
    opts?: { sessionId?: string; limit?: number },
  ): Array<{ sessionId: string; messageId: string; snippet: string; rank: number }>
}

export interface SessionEngineOptions {
  session: SessionRecord
  messages?: Message[]
  provider: Provider
  store: SessionStore
  tools: Tool[]
  compact: CompactPolicy
  model: ModelProfile
  maxRounds: number
  system?: SystemPart[]
  hooks?: import('./permissions/hooks').PermissionHook[]
  fallbackModel?: string
  /** Routes fallback switches to the right provider. Unset keeps the live provider. */
  modelResolver?: import('./model/resolve').ModelResolver
  jsonSchema?: unknown
  bare?: boolean
  additionalDirectories?: string[]
  /** Whether project hooks, allow rules and language servers apply. Unset means they do not. */
  projectTrust?: import('./trust').ProjectTrust
  /** Shown once, as a warning, before the first prompt runs. */
  startupNotice?: string
  interactiveDontAsk?: boolean
  onEnterDontAsk?: () => void
  /** Copied onto each Turn. Unset means local. */
  terminalBackend?: 'local' | 'docker'
  sessionLock?: {
    holderId: string
    ttlMs?: number
  }
  /** Require a passing foreground check after edits. CLI defaults on, core defaults off. */
  verifyOnStop?: boolean
  /** Foreground children working in the same tree share the parent turn tracker. */
  sharedVerification?: import('./loop/verification').Verification
  /** After a tool batch, return newly ready deferred tools (MCP). Prefix stays unchanged. */
  refreshTools?: () => Promise<Tool[] | undefined> | Tool[] | undefined
  /** After a tool batch, take at most one host-queued prompt. */
  drainQueued?: () => string | undefined
  /** After a completed TUI turn, fork a persist-detached memory/skill review. Default off. */
  backgroundReview?: boolean
  /** Reuse a parent FileHistory. Unset creates one for this engine. */
  fileHistory?: import('./session/file-history').FileHistory
  /**
   * When false and `fileHistory` is shared, do not begin/end a generation.
   * Child isolation=none writes stay on the parent's open turn.
   */
  fileHistoryOwnsTurn?: boolean
  research?: ResearchTurnObserver
  askUser: (
    e: Extract<StreamEvent, { type: 'permission_ask' }>,
    signal: AbortSignal,
  ) => Promise<PendingAskAnswer>
  instructionFiles?: import('./config').InstructionFilesMode
}

export interface SessionEngine {
  readonly session: SessionRecord
  readonly tasks: import('./tasks/registry').TaskRegistry
  readonly fileHistory: import('./session/file-history').FileHistory
  submitMessage(input: UserSubmitInput): AsyncGenerator<StreamEvent, RoundEnd>
  applyAskAnswer(
    callId: string,
    answer: PendingAskAnswer,
  ): Promise<'matched' | 'unmatched'>
  replayPendingAsks(): AsyncGenerator<StreamEvent, void>
  enqueueSteer(text: string): void
  drainSteering(): string[]
  /** Host `/queue` drain. Called after each tool round; one item per batch. */
  bindDrainQueued(fn: (() => string | undefined) | undefined): void
  rewindLast(): Promise<{ ok: boolean; notice: string; droppedText?: string }>
  branchAt(
    messageId: string,
  ): Promise<{ ok: true; messages: Message[] } | { ok: true; notice: string } | { ok: false; notice: string }>
  maybeFinishRewindReset(): Promise<{ ran: boolean; ok: boolean; notice?: string }>
  clearKeepId(): Promise<{ ok: true; notice: string } | { ok: false; notice: string }>
  whenTreeStop(): Promise<{ descendantWork: boolean; thisSessionWork: boolean }>
  compactNow(): Promise<void>
  /** Next turn uses `profile` (and `provider` when given); an in-flight loop keeps its own. */
  setModel(profile: ModelProfile, provider?: Provider): Promise<void>
  setPermissionMode(mode: PermissionMode): Promise<void>
  reloadSystem(system: SystemPart[]): void
  setInstructionFiles(mode: import('./config').InstructionFilesMode): void
  setFollowup(text: string): Promise<{ ok: true } | { ok: false; notice: string }>
  clearFollowup(): Promise<void>
  getFollowup(): string | null
  abort(kind?: 'cancel' | 'interrupt'): void
  liveTurnId(): string | null
  /** Fire SessionEnd once, then release the session lock. Safe to call more than once. */
  close(opts?: { releaseLock?: boolean }): Promise<void>
}

export interface QueryLoopOptions {
  turn: Turn
  tools: Tool[]
  provider: Provider
  store: SessionStore
  compact: CompactPolicy
  model: ModelProfile
  system?: SystemPart[]
  getSystem?: () => SystemPart[] | undefined
  hooks?: SessionEngineOptions['hooks']
  askUser: SessionEngineOptions['askUser']
  dontAskSignal?: () => AbortSignal
  research?: {
    modelAttempt(event: ResearchModelAttempt): void
    toolResult(event: ResearchToolResult): void
  }
  /** Present when this loop is a child session. */
  parentSessionId?: string
  tasks?: import('./tasks/registry').TaskRegistry
  fileHistory?: import('./session/file-history').FileHistory
  drainSteering?: () => string[]
  /** Unsaved reminders by the id of the user message they follow. Added to requests only. */
  requestHints?: ReadonlyMap<string, string>
  /** After a tool batch, take at most one host-queued prompt. */
  drainQueued?: () => string | undefined
  fallbackModel?: string
  modelResolver?: import('./model/resolve').ModelResolver
  jsonSchema?: unknown
  verifyOnStop?: boolean
  /** Foreground children working in the same tree share the parent turn tracker. */
  sharedVerification?: import('./loop/verification').Verification
  /** After a tool batch, return newly ready deferred tools (MCP). Prefix stays unchanged. */
  refreshTools?: () => Promise<Tool[] | undefined> | Tool[] | undefined
  /** Parent registrar for in-process child engines. Tree-stop calls child.abort('cancel'). */
  registerChildEngine?: (engine: SessionEngine) => () => void
  instructionFiles?: import('./config').InstructionFilesMode
  /** Live session record. TodoWrite mutates `todos` in place for mid-turn compact/TUI. */
  session?: SessionRecord
  /** Session todos for compact restore. Unset until the engine has a session list. */
  todos?: TodoItem[]
  lifecycle?: {
    run(
      event: string,
      payload: Record<string, unknown>,
    ): Promise<
      | {
          preventContinuation?: boolean
          message?: string
          updatedInput?: Record<string, unknown>
        }
      | undefined
    >
  }
}
