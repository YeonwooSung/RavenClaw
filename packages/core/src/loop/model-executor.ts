import { midTurnRow } from '../prompt/cache'
import type { Message, ProviderErrorLike, ProviderRequest, StreamEvent, TokenUsage } from '../types'
import type { LoopState, PhaseResult } from './phases'
import type { ResearchModelAttempt } from '../research/types'
import { markLastRequestAt } from '../compact/last-request'
import { runAutocompact, selectCompactSpan } from '../compact/prune'
import { compactSummary } from '../compact/summarize'
import { getModelProfile } from '../cost/models'
import { forgetReadsNotInTail } from '../tools/read-files'
import { filterToolsForTurn } from '../tools/skill'
import { isAbortError, nextOrAbort } from './abort'
import { suffixGraceNotice } from './budget'
import { isRestoredNotes, startsUserTurn } from './repair'

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  }
}

function isProviderErrorLike(error: unknown): error is ProviderErrorLike {
  return typeof error === 'object' && error !== null && 'retryable' in error
}

function isAuthError(error: unknown): boolean {
  if (!isProviderErrorLike(error)) return false
  return error.status === 401 || error.status === 403
}

export function isTruncatedStop(reason: string | null): boolean {
  if (reason === null || reason === '') return false
  const n = reason.toLowerCase()
  return n.includes('max_token') || n.includes('length') || n === 'max_output_tokens'
}

const ESCALATED_OUTPUT_TOKENS = 64_000
const ESCALATE_CONTEXT_GUARD = 1_000

export function escalatedOutputTokens(model: { contextWindow: number; reserveOutputTokens: number }): number | null {
  const next = Math.min(ESCALATED_OUTPUT_TOKENS, model.contextWindow - ESCALATE_CONTEXT_GUARD)
  if (!Number.isFinite(next) || next <= model.reserveOutputTokens) return null
  return next
}

function requestMaxTokens(state: LoopState): number {
  if (!state.outputEscalated) return state.model.reserveOutputTokens
  return escalatedOutputTokens(state.model) ?? state.model.reserveOutputTokens
}

function isRetryable(error: unknown): boolean {
  if (isAuthError(error)) return false
  return isProviderErrorLike(error) && error.retryable
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const STALL_FINAL_NOTICE =
  'Repeated tool calls stalled this turn. Answer the user now: summarize what you accomplished, what is still incomplete, and what blocked you. Do not call tools.'

export function snapshotFrozenNames(state: LoopState): string[] {
  return filterToolsForTurn(state.tools, state.turn).map((tool) => tool.name)
}

function wireToolsForTurn(
  state: LoopState,
): Array<{ name: string; description: string; inputSchema: unknown }> {
  if (state.turn.frozenToolNames === undefined) {
    state.turn.frozenToolNames = snapshotFrozenNames(state)
  }
  // Freeze the upper bound for the turn, but never advertise a revoked tool.
  const live = filterToolsForTurn(state.tools, state.turn)
  const byName = new Map(live.map((tool) => [tool.name, tool]))
  const tools: Array<{ name: string; description: string; inputSchema: unknown }> = []
  for (const name of state.turn.frozenToolNames) {
    const tool = byName.get(name)
    if (!tool) continue
    tools.push({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })
  }
  return tools
}

const SHORT_TRANSCRIPT = 12
const OMITTED_TEXT = '(earlier conversation omitted)'

/** One user message per run, since some servers require alternating roles. Keeps every block. */
function joinUserRuns(messages: Message[]): Message[] {
  const out: Message[] = []
  for (const msg of messages) {
    const last = out.at(-1)
    if (msg.role !== 'user' || last?.role !== 'user') {
      out.push(msg)
      continue
    }
    const [first, ...rest] = msg.blocks
    const joined = first?.type === 'text' ? [{ ...first, text: `\n\n${first.text}` }, ...rest] : msg.blocks
    out[out.length - 1] = { ...last, blocks: [...last.blocks, ...joined] }
  }
  return out
}

export function assembleRequest(state: LoopState): ProviderRequest {
  let messages = state.turn.graceUsed
    ? suffixGraceNotice(state.turn.messages, state.stalls?.finalRound ? STALL_FINAL_NOTICE : undefined)
    : state.turn.messages
  // A cut or branched history can begin with a reply, and a request may not.
  if (messages[0]?.role === 'assistant') messages = [midTurnRow(OMITTED_TEXT, 'hint'), ...messages]
  const hints = state.requestHints
  if (hints?.size) {
    messages = messages.flatMap((msg) => {
      const hint = hints.get(msg.id)
      return hint === undefined ? [msg] : [msg, midTurnRow(hint, 'hint')]
    })
  }
  const stalls = state.stalls
  if (!state.turn.graceUsed && stalls?.blockedThisRound === false &&
      stalls.recentRounds.at(-1) && stalls.recentRounds.filter(Boolean).length === 2) {
    messages = suffixGraceNotice(messages,
      'Several tool attempts were blocked. Stop repeating probes. Use available tools and evidence to produce the requested deliverable now if possible. Report any remaining limitation.')
  }
  if (!state.model.supportsThinking) {
    messages = messages.map((msg) => {
      if (msg.role !== 'assistant') return msg
      return { ...msg, blocks: msg.blocks.filter((block) => block.type !== 'thinking') }
    })
  }
  const tools = state.turn.graceUsed ? [] : wireToolsForTurn(state)
  return {
    model: state.turn.model,
    system: state.getSystem?.() ?? state.system ?? [],
    messages: joinUserRuns(messages),
    tools,
    maxTokens: requestMaxTokens(state),
  }
}

const CONTEXT_OVERFLOW =
  /prompt (is )?too long|context.?length|too many tokens|input is too long|exceeds? the context window/i
// Messages that mention tokens or length but that compacting cannot fix.
const RATE_LIMIT = /rate.?limit|per (second|min(ute)?|hour|day)\b|\b[TR]PM\b/i
// The context limit is stated and the request does not fit it, even if max_tokens is named too.
const REQUEST_OVER_LIMIT =
  /context (length|limit|window)\b.*?(your (request|prompt|messages?|input)\b|you requested|input tokens)|exceeds? (the )?context (limit|window)/is
const OUTPUT_LIMIT_INVALID =
  /max_(completion_|output_)?tokens\b.{0,40}?(too large|must be|should be|cannot exceed)/i

export function isContextOverflow(error: unknown): boolean {
  const status = isProviderErrorLike(error) ? error.status : undefined
  if (status === 413) return true
  if (status === 429) return false
  const message = error instanceof Error ? error.message : String(error)
  if (RATE_LIMIT.test(message)) return false
  if (REQUEST_OVER_LIMIT.test(message)) return true
  if (OUTPUT_LIMIT_INVALID.test(message)) return false
  return CONTEXT_OVERFLOW.test(message)
}

export async function* streamModel(
  state: LoopState,
  req: ProviderRequest,
): AsyncGenerator<StreamEvent, PhaseResult> {
  const maxTries = 8
  const baseMs = 500
  let compactRetried = false
  let current = req

  for (let attempt = 0; attempt < maxTries; attempt++) {
    if (state.turn.abort.signal.aborted) {
      state.streamAborted = true
      return { action: 'continue' }
    }

    state.pendingText = ''
    state.pendingThinking = ''
    delete state.pendingOpenAIReasoning
    state.pendingToolCalls = []
    state.streamAborted = false
    state.lastStopReason = null

    const model = current.model
    const recordedAttempt = ++state.modelAttempts
    const recordAttempt = (outcome: ResearchModelAttempt['outcome']) => {
      state.research?.modelAttempt({ round: state.turn.round, attempt: recordedAttempt, model, outcome })
    }
    try {
      const iterator = state.provider
        .stream(current, state.turn.abort.signal)
        [Symbol.asyncIterator]()
      markLastRequestAt(state.turn.sessionId)
      while (true) {
        const step = await nextOrAbort(iterator, state.turn.abort.signal)
        if (step === 'aborted') {
          state.streamAborted = true
          recordAttempt('cancelled')
          try {
            await iterator.return?.()
          } catch {
            // ignore iterator cleanup
          }
          return { action: 'continue' }
        }
        if (step.done) break
        const chunk = step.value
        switch (chunk.type) {
          case 'text_delta':
            state.pendingText += chunk.text
            yield { type: 'text_delta', text: chunk.text }
            break
          case 'thinking_delta':
            state.pendingThinking += chunk.text
            yield { type: 'thinking_delta', text: chunk.text }
            break
          case 'openai_reasoning':
            state.pendingOpenAIReasoning ??= []
            state.pendingOpenAIReasoning.push(chunk)
            break
          case 'tool_call': {
            const { id, name, parseError } = chunk
            // The call is stored and sent back to the provider, which takes only an object here.
            const input = parseError ? {} : chunk.input
            state.pendingToolCalls.push({ id, name, input, ...(parseError ? { parseError } : {}) })
            yield { type: 'tool_call', id, name, input }
            break
          }
          case 'usage':
            state.pendingUsage = chunk.usage
            state.turn.usage = addUsage(state.turn.usage, chunk.usage)
            yield { type: 'usage', usage: chunk.usage }
            break
          case 'stop':
            state.lastStopReason = chunk.reason
            break
        }
      }
      const bumped = escalatedOutputTokens(state.model)
      if (
        bumped !== null &&
        !state.outputEscalated &&
        current.maxTokens < bumped &&
        state.pendingToolCalls.length === 0 &&
        isTruncatedStop(state.lastStopReason)
      ) {
        recordAttempt('output_escalated')
        state.outputEscalated = true
        current = { ...current, maxTokens: bumped }
        yield { type: 'status', message: 'output truncated; escalating' }
        continue
      }
      recordAttempt('completed')
      return { action: 'continue' }
    } catch (error) {
      if (isAbortError(error) || state.turn.abort.signal.aborted) {
        recordAttempt('cancelled')
        state.streamAborted = true
        return { action: 'continue' }
      }
      if (isContextOverflow(error)) {
        if (compactRetried) {
          recordAttempt('failed')
          return { action: 'return', end: { reason: 'context_full' } }
        }
        compactRetried = true
        const recovered = yield* reactiveCompact(state)
        if (recovered.aborted) {
          recordAttempt('cancelled')
          state.streamAborted = true
          return { action: 'continue' }
        }
        if (!recovered.ok) {
          recordAttempt('failed')
          return { action: 'return', end: { reason: 'model_error', error } }
        }
        recordAttempt('context_retry')
        current = assembleRequest(state)
        attempt = -1
        continue
      }
      if (isAuthError(error) || !isRetryable(error)) {
        recordAttempt('failed')
        return { action: 'return', end: { reason: 'model_error', error } }
      }
      const fallback = state.fallbackModel
      if (
        fallback !== undefined &&
        fallback !== '' &&
        fallback !== state.turn.model &&
        !state.fallbackUsed
      ) {
        state.fallbackUsed = true
        const resolved = state.modelResolver?.resolve(fallback)
        if (resolved !== undefined && !resolved.ok) {
          yield { type: 'status', message: `fallback model ${fallback} unavailable: ${resolved.error}` }
        } else {
          recordAttempt('fallback')
          if (resolved !== undefined) state.provider = resolved.provider
          state.turn.model = fallback
          state.model = resolved !== undefined ? resolved.profile : getModelProfile(fallback)
          yield { type: 'status', message: `fallback model ${fallback}` }
          current = assembleRequest(state)
          attempt = -1
          continue
        }
      }
      if (attempt === maxTries - 1) {
        recordAttempt('failed')
        return { action: 'return', end: { reason: 'model_error', error } }
      }
      recordAttempt('retry')
      const backoff = baseMs * 2 ** attempt
      const jitter = Math.random() * backoff * 0.25
      await sleep(backoff + jitter)
    }
  }

  return {
    action: 'return',
    end: { reason: 'model_error', error: new Error('retries exhausted') },
  }
}

/** A third of the rows. A very short transcript also keeps the current prompt if half of it holds that. */
function recoveryTail(messages: Message[]): number {
  const third = Math.max(1, Math.floor(messages.length / 3))
  if (messages.length >= SHORT_TRANSCRIPT) return third
  const rows = messages.filter((msg) => !isRestoredNotes(msg))
  const prompt = rows.findLastIndex(startsUserTurn)
  const fromPrompt = rows.length - prompt
  return prompt > 0 && fromPrompt <= Math.ceil(messages.length / 2) ? Math.max(third, fromPrompt) : third
}

async function* reactiveCompact(
  state: LoopState,
): AsyncGenerator<StreamEvent, { ok: boolean; aborted: boolean }> {
  if (state.turn.abort.signal.aborted) return { ok: false, aborted: true }
  try {
    // A provider rejection after proactive compaction needs a smaller tail. The notes are written next to it,
    // and there is only one retry. selectCompactSpan still keeps complete tool-call/result pairs.
    const compact = state.compactBoundaryId === undefined ? state.compact : {
      ...state.compact,
      protectLastMessages: Math.min(state.compact.protectLastMessages,
        recoveryTail(state.turn.messages)),
    }
    const { middle } = await selectCompactSpan({
      messages: state.turn.messages,
      protectLastMessages: compact.protectLastMessages,
      store: state.store,
      sessionId: state.turn.sessionId,
    })
    if (middle.length === 0) return { ok: false, aborted: false }
    const summary = await compactSummary(
      middle,
      state.compact,
      state.provider,
      state.model,
      state.turn.abort.signal,
    )
    if (state.turn.abort.signal.aborted) return { ok: false, aborted: true }
    const result = await runAutocompact({
      messages: state.turn.messages,
      compact,
      model: state.model,
      store: state.store,
      sessionId: state.turn.sessionId,
      generation: state.turn.compactGeneration,
      summary,
      cwd: state.turn.projectCwd ?? state.turn.cwd,
      readCwd: state.turn.cwd,
      ...(state.todos !== undefined ? { todos: state.todos } : {}),
    })
    state.turn.messages = result.messages
    forgetReadsNotInTail(state.turn, result.messages)
    state.turn.compactGeneration = result.generation
    state.compactBoundaryId = result.messages.at(-1)?.id
    yield { type: 'compact', summary, generation: result.generation }
    return { ok: true, aborted: false }
  } catch (error) {
    if (isAbortError(error) || state.turn.abort.signal.aborted) {
      return { ok: false, aborted: true }
    }
    return { ok: false, aborted: false }
  }
}
