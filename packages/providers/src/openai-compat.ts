import type {
  ContentBlock,
  Message,
  ModelProfile,
  Provider,
  ProviderChunk,
  ProviderRequest,
  SystemPart,
  TokenUsage,
} from '@ravenclaw/core'
import { getModelProfile, isContextOverflow } from '@ravenclaw/core'
import {
  fetchWithSingleRetry,
  isAbortError,
  iterateSse,
  joinUrl,
  streamDroppedError,
  throwForHttpError,
  tryParseJson,
} from './errors'
import { argumentText, PendingToolCalls, type PendingToolCall } from './tool-calls'
import { mapOpenAIUsage } from './usage'

const DEFAULT_BASE_URL = 'https://api.openai.com/v1'

export interface OpenAICompatProviderOptions {
  apiKey: string
  baseUrl?: string
  defaultModel?: string
  id?: string
}

export class OpenAICompatProvider implements Provider {
  readonly id: string
  readonly apiMode = 'openai_compat' as const

  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly defaultModel?: string
  /** Set when the server rejected `stream_options`. */
  private omitStreamOptions = false
  /** OpenAI replaced `max_tokens`, and its reasoning models reject it. Many other servers know only the old name. */
  private limitField: LimitField

  constructor(opts: OpenAICompatProviderOptions) {
    this.id = opts.id ?? 'openai_compat'
    this.apiKey = opts.apiKey
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
    this.limitField = isOpenAIHost(this.baseUrl) ? 'max_completion_tokens' : 'max_tokens'
    if (opts.defaultModel !== undefined) this.defaultModel = opts.defaultModel
  }

  profile(model: string): ModelProfile {
    return getModelProfile(model)
  }

  async *stream(req: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderChunk> {
    const model = req.model || this.defaultModel || req.model
    const includeThinking = this.profile(model).supportsThinking
    const payload: Record<string, unknown> = {
      model,
      messages: buildOpenAIMessages(req.system, req.messages, includeThinking),
      stream: true,
    }
    if (req.tools.length > 0) payload.tools = req.tools.map(toOpenAITool)

    const response = await this.request(payload, req.maxTokens, signal)
    if (!response.ok) await throwForHttpError(response)
    if (!response.body) throw streamDroppedError(0)

    let bytes = 0
    let stopReason: string | null = null
    let usage: TokenUsage | undefined
    const calls = new PendingToolCalls()
    const slots: ToolSlots = { byIndex: new Map(), byId: new Map(), ids: new Map(), last: undefined, inDelta: new Set() }

    try {
      for await (const event of iterateSse(response.body, (n) => {
        bytes += n
      })) {
        if (signal.aborted) throw abortLike()
        if (event.data === '[DONE]') {
          yield* calls.finish(stopReason, true)
          if (usage) yield { type: 'usage', usage }
          yield { type: 'stop', reason: stopReason }
          return
        }
        const parsed = tryParseJson(event.data)
        if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') continue
        const chunk = parsed.value as OpenAIStreamChunk

        // Some servers repeat a running total on every chunk. The last one is the total.
        usage = mapOpenAIUsage(chunk.usage) ?? usage

        const choice = chunk.choices?.[0]
        const delta = choice?.delta
        if (delta?.content) yield { type: 'text_delta', text: delta.content }
        if (delta?.reasoning_content) {
          yield { type: 'thinking_delta', text: delta.reasoning_content }
        }

        if (delta?.tool_calls) {
          slots.inDelta.clear()
          for (const part of delta.tool_calls) accumulateOpenAITool(calls, slots, part)
          yield* calls.ready()
        }

        if (choice?.finish_reason != null && choice.finish_reason !== '') {
          stopReason = choice.finish_reason
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw error
      throw streamDroppedError(bytes)
    }

    yield* calls.finish(stopReason, false)
    if (usage) yield { type: 'usage', usage }
    yield { type: 'stop', reason: stopReason }
  }

  /**
   * Asks for usage and sets the output limit. When the server rejects `stream_options` or the name of the limit,
   * asks again without the first or with the other name, once for each.
   */
  private async request(payload: Record<string, unknown>, maxTokens: number, signal: AbortSignal): Promise<Response> {
    let omitStreamOptions = this.omitStreamOptions
    let limitField = this.limitField
    /** The answer to the first name of the limit, once the other one is tried. */
    let firstRefusal: Response | undefined
    while (true) {
      const response = await this.post({
        ...payload,
        [limitField]: maxTokens,
        ...(omitStreamOptions ? {} : { stream_options: { include_usage: true } }),
      }, signal)
      if (response.ok) {
        // Only a success shows that a field was the problem. An error can also quote the request.
        this.omitStreamOptions = omitStreamOptions
        this.limitField = limitField
        return response
      }
      const refusal = await fieldRefusal(response)
      const other = limitField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'
      if (!omitStreamOptions && refusal.includes('stream_options')) {
        omitStreamOptions = true
      } else if (firstRefusal && refusal !== '') {
        // The other name did not help, so the first answer says what the problem is. A prompt that is too long is
        // a problem of its own, which a compaction solves.
        return isContextOverflow(new Error(refusal)) ? response : firstRefusal
      } else if (!firstRefusal && refusesName(refusal, limitField, other)) {
        firstRefusal = response
        limitField = other
      } else {
        return response
      }
    }
  }

  private post(payload: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    return fetchWithSingleRetry(
      joinUrl(this.baseUrl, '/chat/completions'),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...orcaAttributionHeaders(this.id, this.baseUrl),
        },
        body: JSON.stringify(payload),
        signal,
      },
      signal,
    )
  }
}

interface OpenAIStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: OpenAIToolDelta[]
    }
    finish_reason?: string | null
  }>
  usage?: unknown
}

interface OpenAIToolDelta {
  index?: number | null
  id?: string
  type?: string
  function?: { name?: string; arguments?: unknown }
}

interface ToolSlots {
  byIndex: Map<number, PendingToolCall>
  byId: Map<string, PendingToolCall>
  /** The id that the server first sent for each call. Two calls can share one. */
  ids: Map<PendingToolCall, string>
  last: PendingToolCall | undefined
  /** Calls that the current delta has already named. */
  inDelta: Set<PendingToolCall>
}

type LimitField = 'max_tokens' | 'max_completion_tokens'

function isOpenAIHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).host === 'api.openai.com'
  } catch {
    return false
  }
}

/** The body of an answer that can mean an unknown field, else ''. */
async function fieldRefusal(response: Response): Promise<string> {
  // Some servers send 422 for an unknown field.
  if (response.status !== 400 && response.status !== 422) return ''
  // A copy, since the caller reads the body for its error message.
  return response.clone().text().catch(() => '')
}

const VALUE_REFUSED =
  /too (large|high|big|many|long)|at most|less than|no more than|exceed|above|out of range|valid range|maximum (value|context|allowed)|context length|unsupported value/i
const NAME_REFUSED = /unsupported|not supported|unknown|unrecogni[sz]ed|not permitted|not allowed|extra_forbidden/i

/** Whether the server does not know the field. A value that it finds too high would be too high under any name. */
function refusesName(refusal: string, field: LimitField, other: LimitField): boolean {
  if (VALUE_REFUSED.test(refusal)) return false
  return refusal.includes(other) || (refusal.includes(field) && NAME_REFUSED.test(refusal))
}

function orcaAttributionHeaders(id: string, baseUrl: string): Record<string, string> {
  if (id !== 'orcarouter') return {}
  try {
    if (new URL(baseUrl).host !== 'api.orcarouter.ai') return {}
  } catch {
    return {}
  }
  return {
    'HTTP-Referer': 'https://github.com/YeonwooSung/RavenClaw',
    'X-Title': 'RavenClaw',
  }
}

function abortLike(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

function isImageBlock(block: {
  type: string
  mediaType?: string
  data?: string
}): block is { type: 'image'; mediaType: string; data: string } {
  return (
    block.type === 'image' &&
    typeof block.mediaType === 'string' &&
    block.mediaType.length > 0 &&
    typeof block.data === 'string' &&
    block.data.length > 0
  )
}

function mapOpenAIMultimodal(
  blocks: Array<{ type: string; text?: string; mediaType?: string; data?: string }>,
): string | unknown[] {
  const parts: unknown[] = []
  let hasImage = false
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push({ type: 'text', text: block.text })
    } else if (isImageBlock(block)) {
      hasImage = true
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${block.mediaType};base64,${block.data}` },
      })
    }
  }
  if (!hasImage) return joinText(blocks, false)
  return parts
}

function joinText(blocks: Array<{ type: string; text?: string }>, includeThinking: boolean): string {
  let out = ''
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') out += block.text
    else if (includeThinking && block.type === 'thinking' && typeof block.text === 'string') {
      out += block.text
    }
  }
  return out
}

function buildOpenAIMessages(
  system: SystemPart[],
  messages: Message[],
  includeThinking: boolean,
): unknown[] {
  const out: unknown[] = []
  if (system.length > 0) {
    let text = ''
    for (const part of system) text += part.text
    out.push({ role: 'system', content: text })
  }
  let i = 0
  while (i < messages.length) {
    const msg = messages[i]
    if (!msg) break
    if (msg.role === 'user') {
      out.push({ role: 'user', content: mapOpenAIMultimodal(msg.blocks) })
      i += 1
      continue
    }
    if (msg.role === 'tool') {
      const imageBlocks: Array<{ type: string; text?: string; mediaType?: string; data?: string }> = []
      while (i < messages.length) {
        const tool = messages[i]
        if (!tool || tool.role !== 'tool') break
        out.push({
          role: 'tool',
          tool_call_id: tool.toolUseId,
          content: joinText(tool.blocks, false),
        })
        if (tool.blocks.some(isImageBlock)) imageBlocks.push(...tool.blocks)
        i += 1
      }
      if (imageBlocks.length > 0) {
        out.push({ role: 'user', content: mapOpenAIMultimodal(imageBlocks) })
      }
      continue
    }
    const toolCalls = msg.blocks
      .filter((block): block is Extract<ContentBlock, { type: 'tool_use' }> => block.type === 'tool_use')
      .map((block) => ({
        id: block.id,
        type: 'function' as const,
        function: { name: block.name, arguments: JSON.stringify(block.input) },
      }))
    const content = joinText(msg.blocks, includeThinking)
    if (toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: content.length > 0 ? content : null,
        tool_calls: toolCalls,
      })
    } else {
      out.push({ role: 'assistant', content })
    }
    i += 1
  }
  return out
}

function toOpenAITool(tool: { name: string; description: string; inputSchema: unknown }): unknown {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }
}

function accumulateOpenAITool(calls: PendingToolCalls, slots: ToolSlots, part: OpenAIToolDelta): void {
  const { byIndex, byId, ids } = slots
  const name = part.function?.name
  const args = part.function?.arguments
  let call = findOpenAITool(slots, part)
  if (call && name && startsNewCall(slots, part, call, name, argumentText(args) ?? '')) call = undefined
  if (!call) {
    call = calls.add()
    // Nothing marks the end of a single call here. The finish reason covers all of them.
    call.ended = true
    if (typeof part.index === 'number') byIndex.set(part.index, call)
    // A server that drops zero values leaves out only index 0.
    else if (slots.last === undefined) byIndex.set(0, call)
  }
  slots.last = call
  slots.inDelta.add(call)
  if (part.id) {
    if (!ids.has(call)) {
      // Results are paired by id, so a second call with a used id gets its own.
      if (![...ids.values()].includes(part.id)) call.id = part.id
      ids.set(call, part.id)
    }
    byId.set(part.id, call)
  }
  if (name) call.name = name
  if (typeof args === 'string') call.append(args)
  else call.replace(argumentText(args) ?? '')
}

/** The call that the index or the id points to. Without either, the last one. */
function findOpenAITool(slots: ToolSlots, part: OpenAIToolDelta): PendingToolCall | undefined {
  const { byIndex, byId, ids, last } = slots
  const call = typeof part.index === 'number' ? byIndex.get(part.index) : last
  if (!call || !part.id || ids.get(call) === part.id) return call
  const known = byId.get(part.id)
  if (known) return known
  // Some servers send index 0 for every call, or send the id late. A new id with a name is a new call,
  // unless it completes a call that has neither.
  if (part.function?.name && (call.name !== '' || ids.has(call))) return undefined
  return typeof part.index === 'number' || !ids.has(call) ? call : undefined
}

/** A named delta can start another call where the index and the id do not say so. */
function startsNewCall(
  slots: ToolSlots,
  part: OpenAIToolDelta,
  call: PendingToolCall,
  name: string,
  args: string,
): boolean {
  // A name may grow until the arguments start. Any other change is another call, which must not get these arguments.
  if (call.name !== '' && name !== call.name) return call.hasArguments || !name.startsWith(call.name)
  if (slots.ids.has(call) && (typeof part.index === 'number' || part.id)) return false
  return slots.inDelta.has(call) || call.isPast(args)
}
