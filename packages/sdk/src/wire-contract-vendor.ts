import { AnthropicMessagesProvider, OpenAICompatProvider, OpenAIResponsesProvider } from '@ravenclaw/providers'
import type { Provider } from '@ravenclaw/core'
import {
  checkAnthropicRequest,
  checkChatRequest,
  checkResponsesRequest,
  describeViolation,
  type Violation,
} from './wire-contract-rules.ts'
import type { PrefixCheck } from './wire-contract-prefix.ts'

export type VendorName = 'anthropic' | 'chat' | 'responses'

export interface Reply {
  thinking?: string
  text?: string
  /** `args` is the text the model writes, which may not be JSON. */
  calls?: Array<{ name: string; args: string }>
  /** Why the reply ends. Defaults to a normal end. With 'length' the last call may be cut off. */
  stop?: 'length'
  /** Prompt tokens to report. */
  promptTokens?: number
  /** How many of them came from the cache and went into it. Anthropic only. */
  cache?: { read: number; write: number }
  /** Sends all of the above without an end, calls this once it is read, and waits for the client to abort. */
  hang?: () => void
  /** Refuses the request because the prompt is too long. */
  overflow?: true
}

export interface WireRequest {
  vendor: VendorName
  body: Record<string, unknown>
}

interface Vendor {
  url: string
  model: string
  provider: () => Provider
  check: (body: unknown) => Violation[]
  error: (message: string, overflow: boolean) => unknown
  overflowText: string
  /** The events of a reply. `ending` holds those that a reply that hangs does not reach. */
  stream: (reply: Reply, id: (prefix: string) => string) => { events: string[]; ending: string[] }
}

const event = (data: { type: string; [key: string]: unknown }): string =>
  `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`

/** Short pieces, so that a delta ends inside words, keys and escapes. */
function pieces(text: string, size = 5): string[] {
  const chars = [...text]
  const out: string[] = []
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''))
  return out
}

function anthropicStream(reply: Reply, id: (prefix: string) => string): { events: string[]; ending: string[] } {
  const events = [
    event({
      type: 'message_start',
      message: {
        id: id('msg'), type: 'message', role: 'assistant', content: [], stop_reason: null,
        usage: {
          input_tokens: (reply.promptTokens ?? 100) - (reply.cache ? reply.cache.read + reply.cache.write : 0),
          output_tokens: 1,
          ...(reply.cache
            ? { cache_read_input_tokens: reply.cache.read, cache_creation_input_tokens: reply.cache.write }
            : {}),
        },
      },
    }),
    event({ type: 'ping' }),
  ]
  let index = 0
  const block = (start: Record<string, unknown>, deltas: Array<Record<string, unknown>>): void => {
    events.push(event({ type: 'content_block_start', index, content_block: start }))
    for (const delta of deltas) events.push(event({ type: 'content_block_delta', index, delta }))
    events.push(event({ type: 'content_block_stop', index }))
    index += 1
  }
  if (reply.thinking !== undefined) {
    block({ type: 'thinking', thinking: '', signature: '' }, [
      ...pieces(reply.thinking).map((thinking) => ({ type: 'thinking_delta', thinking })),
      { type: 'signature_delta', signature: id('sig') },
    ])
  }
  if (reply.text) block({ type: 'text', text: '' }, pieces(reply.text).map((text) => ({ type: 'text_delta', text })))
  for (const call of reply.calls ?? []) {
    block({ type: 'tool_use', id: id('toolu'), name: call.name, input: {} }, [
      { type: 'input_json_delta', partial_json: '' },
      ...pieces(call.args).map((partial_json) => ({ type: 'input_json_delta', partial_json })),
    ])
  }
  const stop_reason = reply.stop === 'length' ? 'max_tokens' : reply.calls?.length ? 'tool_use' : 'end_turn'
  return {
    events,
    ending: [
      event({ type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } }),
      event({ type: 'message_stop' }),
    ],
  }
}

function chatStream(reply: Reply, id: (prefix: string) => string): { events: string[]; ending: string[] } {
  const base = { id: id('chatcmpl'), object: 'chat.completion.chunk', created: 1, model: 'mock' }
  const line = (rest: Record<string, unknown>): string => `data: ${JSON.stringify({ ...base, ...rest })}\n\n`
  const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null): string =>
    line({ choices: [{ index: 0, delta, finish_reason }], usage: null })
  const events = [chunk({ role: 'assistant', content: reply.calls?.length ? null : '' })]
  for (const content of pieces(reply.text ?? '')) events.push(chunk({ content }))
  reply.calls?.forEach((call, index) => {
    events.push(chunk({
      tool_calls: [{ index, id: id('call'), type: 'function', function: { name: call.name, arguments: '' } }],
    }))
    for (const args of pieces(call.args)) events.push(chunk({ tool_calls: [{ index, function: { arguments: args } }] }))
  })
  const prompt_tokens = reply.promptTokens ?? 100
  return {
    events,
    ending: [
      chunk({}, reply.stop === 'length' ? 'length' : reply.calls?.length ? 'tool_calls' : 'stop'),
      line({ choices: [], usage: { prompt_tokens, completion_tokens: 20, total_tokens: prompt_tokens + 20 } }),
      'data: [DONE]\n\n',
    ],
  }
}

function responsesStream(reply: Reply, id: (prefix: string) => string): { events: string[]; ending: string[] } {
  const response = { id: id('resp'), object: 'response', status: 'in_progress', output: [] }
  const events = [event({ type: 'response.created', response })]
  let output_index = 0
  if (reply.thinking !== undefined) {
    const item = { type: 'reasoning', id: id('rs'), summary: [] }
    events.push(event({ type: 'response.output_item.added', output_index, item }))
    events.push(event({ type: 'response.output_item.done', output_index, item }))
    output_index += 1
  }
  if (reply.text) {
    const item = { type: 'message', id: id('msg'), role: 'assistant' }
    events.push(event({ type: 'response.output_item.added', output_index, item: { ...item, content: [] } }))
    for (const delta of pieces(reply.text)) {
      events.push(event({ type: 'response.output_text.delta', item_id: item.id, output_index, content_index: 0, delta }))
    }
    const content = [{ type: 'output_text', text: reply.text }]
    events.push(event({ type: 'response.output_text.done', item_id: item.id, output_index, text: reply.text }))
    events.push(event({ type: 'response.output_item.done', output_index, item: { ...item, content } }))
    output_index += 1
  }
  for (const call of reply.calls ?? []) {
    const item = { type: 'function_call', id: id('fc'), call_id: id('call'), name: call.name }
    const at = { item_id: item.id, output_index }
    events.push(event({ type: 'response.output_item.added', output_index, item: { ...item, arguments: '' } }))
    for (const delta of pieces(call.args)) events.push(event({ type: 'response.function_call_arguments.delta', ...at, delta }))
    events.push(event({ type: 'response.function_call_arguments.done', ...at, arguments: call.args }))
    events.push(event({ type: 'response.output_item.done', output_index, item: { ...item, arguments: call.args } }))
    output_index += 1
  }
  const usage = { input_tokens: reply.promptTokens ?? 100, output_tokens: 20 }
  const cut = reply.stop === 'length'
  return {
    events,
    ending: [
      event({
        type: cut ? 'response.incomplete' : 'response.completed',
        response: {
          ...response, status: cut ? 'incomplete' : 'completed', usage,
          incomplete_details: cut ? { reason: 'max_output_tokens' } : null,
        },
      }),
    ],
  }
}

const openAiError = (message: string, overflow: boolean): unknown => ({
  error: { message, type: 'invalid_request_error', param: null, code: overflow ? 'context_length_exceeded' : null },
})

export const VENDORS: Record<VendorName, Vendor> = {
  anthropic: {
    url: 'https://api.anthropic.com/v1/messages',
    model: 'claude-sonnet-5',
    provider: () => new AnthropicMessagesProvider({ apiKey: 'test' }),
    check: checkAnthropicRequest,
    error: (message) => ({ type: 'error', error: { type: 'invalid_request_error', message }, request_id: 'req_test' }),
    overflowText: 'prompt is too long: 250000 tokens > 200000 maximum',
    stream: anthropicStream,
  },
  chat: {
    url: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-5.6-terra',
    provider: () => new OpenAICompatProvider({ apiKey: 'test' }),
    check: checkChatRequest,
    error: openAiError,
    overflowText: 'Your input exceeds the context window of this model.',
    stream: chatStream,
  },
  responses: {
    url: 'https://api.openai.com/v1/responses',
    model: 'gpt-5.6-terra',
    provider: () => new OpenAIResponsesProvider({ apiKey: 'test' }),
    check: checkResponsesRequest,
    error: openAiError,
    overflowText: 'Your input exceeds the context window of this model.',
    stream: responsesStream,
  },
}

/** Cuts lines, events and multi-byte characters. The odd sizes keep the cuts from lining up. */
const CHUNK_BYTES = [1, 7, 2, 61, 3, 13, 233]

function bodyStream(events: string[], hang: (() => void) | undefined, signal: AbortSignal | null | undefined): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(events.join(''))
  let at = 0
  let turn = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (at < bytes.length) {
        const size = CHUNK_BYTES[turn++ % CHUNK_BYTES.length] ?? 1
        controller.enqueue(bytes.slice(at, at + size))
        at += size
        return
      }
      if (hang) {
        const aborted = new Promise<void>((resolve) => {
          if (!signal || signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
        hang()
        await aborted
        try {
          controller.error(new DOMException('The operation was aborted.', 'AbortError'))
        } catch {
          // The client has already let go of the stream.
        }
        return
      }
      controller.close()
    },
  }, { highWaterMark: 0 })
}

/** Stands in for all three vendors. Answers a request that breaks a rule with a 400, and remembers it. */
export class MockVendors {
  readonly requests: WireRequest[] = []
  readonly problems: string[] = []
  private ids = 0

  constructor(
    private readonly reply: (request: WireRequest, index: number) => Reply,
    private readonly prefix?: PrefixCheck,
  ) {}

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input)
    const known = (Object.keys(VENDORS) as VendorName[]).find((name) => VENDORS[name].url === url)
    if (known === undefined) {
      this.problems.push(`request to an unknown URL: ${url}`)
      throw new Error(`the wire contract mock does not know ${url}`)
    }
    const vendor = VENDORS[known]
    const index = this.requests.length
    let body: Record<string, unknown>
    try {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>
    } catch (error) {
      return this.refuse(known, index, [{ rule: 'body is JSON', at: 'body', detail: String(error) }])
    }
    this.requests.push({ vendor: known, body })
    const violations = vendor.check(body)
    if (violations.length > 0) return this.refuse(known, index, violations)
    this.problems.push(...(this.prefix?.check({ vendor: known, body }, index) ?? []))

    const reply = this.reply({ vendor: known, body }, index)
    if (reply.overflow) return Response.json(vendor.error(vendor.overflowText, true), { status: 400 })
    const { events, ending } = vendor.stream(reply, (prefix) => `${prefix}_${String(++this.ids).padStart(8, '0')}`)
    const stream = bodyStream(reply.hang ? events : [...events, ...ending], reply.hang, init?.signal)
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
  }

  private refuse(name: VendorName, index: number, violations: Violation[]): Response {
    const lines = violations.map(describeViolation)
    this.problems.push(...lines.map((line) => `${name} request ${index}: ${line}`))
    return Response.json(VENDORS[name].error(lines.join('; '), false), { status: 400 })
  }

  /** Throws for every broken rule, even if the loop got over the 400. */
  assertClean(): void {
    if (this.problems.length > 0) throw new Error(`wire contract broken:\n${this.problems.join('\n')}`)
  }
}
