import { afterEach, describe, expect, test } from 'bun:test'
import {
  createMemoryStore,
  createSessionEngine,
  defaultCompactPolicy,
  estimateUsd,
  getModelProfile,
  type CompactPolicy,
  type Message,
  type Provider,
  type ProviderChunk,
  type ProviderRequest,
  type SessionRecord,
  type StreamEvent,
  type Tool,
} from '@ravenclaw/core'
import { ProviderError } from './errors'
import { OpenAICompatProvider } from './openai-compat'
import { OpenAIResponsesProvider } from './responses'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

type Payload = Record<string, unknown> & { stream_options?: unknown; messages: unknown[] }

/** Answers request n with `replies[n]`, and the last reply after that. */
function serve(...replies: Array<(payload: Payload) => Response>): Payload[] {
  const payloads: Payload[] = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as Payload
    payloads.push(payload)
    const reply = replies[Math.min(payloads.length, replies.length) - 1]
    if (!reply) throw new Error('no reply')
    return reply(payload)
  }) as unknown as typeof fetch
  return payloads
}

const sse = (...events: unknown[]) => () =>
  new Response(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''))
const text = (content: string, extra: object = {}) => ({ choices: [{ delta: { content }, finish_reason: null }], ...extra })
const stop = (extra: object = {}) => ({ choices: [{ delta: {}, finish_reason: 'stop' }], ...extra })
const ok = sse(text('hi'), stop(), '[DONE]')
const rejected = (body = 'Unrecognized request argument supplied: stream_options', status = 400) => () =>
  new Response(JSON.stringify({ error: { message: body } }), { status })

const req: ProviderRequest = {
  model: 'm',
  system: [],
  messages: [{ id: 'u1', role: 'user', blocks: [{ type: 'text', text: 'hi' }], createdAt: 1 }],
  tools: [],
  maxTokens: 128,
}

async function collect(provider: Provider): Promise<ProviderChunk[]> {
  const out: ProviderChunk[] = []
  for await (const chunk of provider.stream(req, new AbortController().signal)) out.push(chunk)
  return out
}

const failure = (provider: Provider) => collect(provider).then(() => undefined, (e: unknown) => e)
const chat = () => new OpenAICompatProvider({ apiKey: 'k' })
const responses = () => new OpenAIResponsesProvider({ apiKey: 'k' })

async function chatUsage(usage: unknown) {
  serve(sse(text('hi'), stop(), { choices: [], usage }, '[DONE]'))
  return (await collect(chat())).flatMap((c) => (c.type === 'usage' ? [c.usage] : []))
}

async function responsesUsage(usage: unknown) {
  serve(sse({ type: 'response.completed', response: { status: 'completed', usage } }))
  return (await collect(responses())).flatMap((c) => (c.type === 'usage' ? [c.usage] : []))
}

describe('chat completions usage stream', () => {
  test('asks for usage and reads the last chunk, after the finish reason and null usage', async () => {
    const payloads = serve(
      sse(
        text('hi', { usage: null }),
        stop({ usage: null }),
        { choices: [], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } } },
        '[DONE]',
      ),
    )
    expect(await collect(chat())).toEqual([
      { type: 'text_delta', text: 'hi' },
      { type: 'usage', usage: { input: 40, output: 7, cacheRead: 60, cacheWrite: 0 } },
      { type: 'stop', reason: 'stop' },
    ])
    expect(payloads[0]?.stream_options).toEqual({ include_usage: true })
  })

  test('cumulative usage on every chunk is reported once, with the final value', async () => {
    const usage = (completion_tokens: number) => ({ usage: { prompt_tokens: 50, completion_tokens } })
    for (const end of [['[DONE]'], []]) {
      serve(sse(text('a', usage(1)), text('b', usage(2)), stop(usage(3)), ...end))
      const chunks = await collect(chat())
      expect(chunks.filter((c) => c.type === 'usage')).toEqual([
        { type: 'usage', usage: { input: 50, output: 3, cacheRead: 0, cacheWrite: 0 } },
      ])
      expect(chunks.at(-1)).toEqual({ type: 'stop', reason: 'stop' })
    }
  })

  test('an empty usage object neither counts nor hides a real one', async () => {
    serve(sse(text('a', { usage: { prompt_tokens: 50, completion_tokens: 3 } }), stop({ usage: {} }), '[DONE]'))
    expect((await collect(chat())).filter((c) => c.type === 'usage')).toEqual([
      { type: 'usage', usage: { input: 50, output: 3, cacheRead: 0, cacheWrite: 0 } },
    ])
    expect(await chatUsage({ prompt_tokens: 0, completion_tokens: 0 })).toEqual([])
  })
})

describe('input excludes cached tokens', () => {
  test('chat completions', async () => {
    const cases: Array<[object, object]> = [
      [{ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 30 } },
        { input: 10, output: 5, cacheRead: 60, cacheWrite: 30 }],
      [{ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: null },
        { input: 100, output: 5, cacheRead: 0, cacheWrite: 0 }],
      [{ prompt_tokens: 100, completion_tokens: 5, cache_read_input_tokens: 60, cache_creation_input_tokens: 30 },
        { input: 10, output: 5, cacheRead: 60, cacheWrite: 30 }],
      [{ prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 60 } },
        { input: 0, output: 5, cacheRead: 60, cacheWrite: 0 }],
      // Anthropic field names. There, input_tokens leaves out the cache already.
      [{ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 60, cache_creation_input_tokens: 30 },
        { input: 10, output: 5, cacheRead: 60, cacheWrite: 30 }],
    ]
    for (const [raw, mapped] of cases) expect(await chatUsage(raw)).toEqual([mapped as never])
  })

  test('responses', async () => {
    const cases: Array<[object, object]> = [
      [{ input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 60, cache_write_tokens: 30 } },
        { input: 10, output: 5, cacheRead: 60, cacheWrite: 30 }],
      [{ input_tokens: 100, output_tokens: 5 }, { input: 100, output: 5, cacheRead: 0, cacheWrite: 0 }],
      [{ input_tokens: 50, output_tokens: 5, input_tokens_details: { cached_tokens: 60 } },
        { input: 0, output: 5, cacheRead: 60, cacheWrite: 0 }],
      [{ prompt_tokens: 100, completion_tokens: 5, cache_read_input_tokens: 60 },
        { input: 40, output: 5, cacheRead: 60, cacheWrite: 0 }],
    ]
    for (const [raw, mapped] of cases) expect(await responsesUsage(raw)).toEqual([mapped as never])
  })

  test('a cached token is charged once, at the cache price', async () => {
    const profile = getModelProfile('m', { prices: { input: 10, output: 20, cacheRead: 1, cacheWrite: 0 } })
    const [a] = await chatUsage({ prompt_tokens: 1_000_000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 900_000 } })
    const [b] = await responsesUsage({ input_tokens: 1_000_000, output_tokens: 0, input_tokens_details: { cached_tokens: 900_000 } })
    expect(a && estimateUsd(a, profile)).toBeCloseTo(1.9, 10)
    expect(b && estimateUsd(b, profile)).toBeCloseTo(1.9, 10)
  })
})

describe('servers that reject stream_options', () => {
  test('one retry without it, remembered for the provider instance', async () => {
    for (const status of [400, 422]) {
      const payloads = serve(rejected(undefined, status), ok)
      const provider = chat()
      expect(await collect(provider)).toEqual([{ type: 'text_delta', text: 'hi' }, { type: 'stop', reason: 'stop' }])
      await collect(provider)
      expect(payloads.map((p) => 'stream_options' in p)).toEqual([true, false, false])
      const { stream_options: _, ...rest } = payloads[0] as Payload
      expect(payloads[1]).toEqual(rest as Payload)

      await collect(chat())
      expect(payloads.map((p) => 'stream_options' in p)).toEqual([true, false, false, true])
    }
  })

  test('other failures are not retried', async () => {
    for (const reply of [rejected('context length exceeded'), rejected('stream_options overloaded', 503)]) {
      const payloads = serve(reply)
      const error = await failure(chat())
      expect(error).toBeInstanceOf(ProviderError)
      expect(payloads).toHaveLength(1)
    }
    serve(rejected('context length exceeded'))
    expect(String(await failure(chat()))).toContain('context length exceeded')
  })

  test('an error that only echoes the request is retried once and not remembered', async () => {
    const echo = rejected('prompt is too long, request: {"stream_options":{"include_usage":true}}')
    const payloads = serve(echo, rejected('prompt is too long'), ok)
    const provider = chat()
    expect(String(await failure(provider))).toContain('prompt is too long')
    await collect(provider)
    expect(payloads.map((p) => 'stream_options' in p)).toEqual([true, false, true])
  })

  test('it is remembered only after the retry succeeds', async () => {
    for (const status of [429, 503, 401]) {
      const payloads = serve(rejected(), rejected('busy', status), ok)
      const provider = chat()
      expect(await failure(provider)).toMatchObject({ status })
      await collect(provider)
      expect(payloads.map((p) => 'stream_options' in p)).toEqual([true, false, true])
    }
  })

  test('a stream that breaks after output is not sent again', async () => {
    const payloads = serve(() => {
      let sent = false
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) return controller.error(new Error('stream_options'))
            sent = true
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(text('hi'))}\n\n`))
          },
        }),
      )
    })
    expect(await failure(chat())).toMatchObject({ retryable: true })
    expect(payloads).toHaveLength(1)
  })
})

describe('the name of the output limit', () => {
  const other = (baseUrl = 'https://llm.example/v1') => new OpenAICompatProvider({ apiKey: 'k', baseUrl })
  const names = (payloads: Payload[]) =>
    payloads.map((p) => ['max_tokens', 'max_completion_tokens', 'stream_options'].filter((name) => name in p).join(' '))
  const unsupported = rejected("Unsupported parameter: 'max_completion_tokens' is not supported with this model.")

  test('OpenAI gets max_completion_tokens, other servers get max_tokens', async () => {
    const payloads = serve(ok)
    await collect(chat())
    await collect(other())
    await collect(other('https://api.openai.com.example/v1'))
    expect(names(payloads)).toEqual([
      'max_completion_tokens stream_options', 'max_tokens stream_options', 'max_tokens stream_options',
    ])
    expect(payloads[0]?.max_completion_tokens).toBe(128)
    expect(payloads[1]?.max_tokens).toBe(128)
  })

  test('one retry with the other name, remembered for the provider instance', async () => {
    const payloads = serve(
      rejected("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."),
      ok,
    )
    const provider = other()
    await collect(provider)
    await collect(provider)
    expect(names(payloads)).toEqual([
      'max_tokens stream_options', 'max_completion_tokens stream_options', 'max_completion_tokens stream_options',
    ])

    const openai = serve(unsupported, ok)
    await collect(chat())
    expect(names(openai)).toEqual(['max_completion_tokens stream_options', 'max_tokens stream_options'])
  })

  test('it is remembered only after the retry succeeds', async () => {
    const payloads = serve(rejected('max_tokens is not supported'), rejected('busy', 503), ok)
    const provider = other()
    expect(await failure(provider)).toMatchObject({ status: 503 })
    await collect(provider)
    expect(names(payloads)).toEqual([
      'max_tokens stream_options', 'max_completion_tokens stream_options', 'max_tokens stream_options',
    ])
  })

  test('a server that refuses both names is asked twice, and the first error is reported', async () => {
    const payloads = serve(
      rejected('unknown field max_tokens, first'),
      rejected('unknown field max_completion_tokens'),
    )
    expect(String(await failure(other()))).toContain('first')
    expect(payloads).toHaveLength(2)
  })

  for (const message of [
    'max_tokens is too large: 128. The context length is 100 tokens',
    'max_tokens is too large: 128. This model supports at most 100 completion tokens',
    "'max_tokens' or 'max_completion_tokens' is too large: 128. This model's maximum context length is 100 tokens",
    'Invalid max_tokens value, the valid range of max_tokens is [1, 100]',
    'max_tokens must be less than or equal to 100',
    'invalid request, body: {"max_tokens":128}',
  ]) {
    test(`a value that is refused is not a refused name: ${message}`, async () => {
      const payloads = serve(rejected(message), ok)
      expect(String(await failure(other()))).toContain(message.slice(0, 20))
      expect(payloads).toHaveLength(1)
    })
  }

  for (const message of [
    'Unrecognized request argument supplied: max_tokens',
    'max_tokens: Extra inputs are not permitted',
    '{"detail":[{"type":"extra_forbidden","loc":["body","max_tokens"],"msg":"Extra inputs are not permitted"}]}',
    'Unknown parameter: max_tokens',
    "Please use 'max_completion_tokens'",
  ]) {
    test(`the other name is tried after: ${message}`, async () => {
      const payloads = serve(rejected(message, 422), ok)
      await collect(other())
      expect(names(payloads)).toEqual(['max_tokens stream_options', 'max_completion_tokens stream_options'])
    })
  }

  test('any second refusal reports the first one', async () => {
    const payloads = serve(rejected('Unknown parameter: max_tokens'), rejected('something else is wrong', 422), ok)
    const provider = other()
    expect(String(await failure(provider))).toContain('Unknown parameter: max_tokens')
    await collect(provider)
    expect(names(payloads)).toEqual([
      'max_tokens stream_options', 'max_completion_tokens stream_options', 'max_tokens stream_options',
    ])
  })

  for (const message of [
    "This model's maximum context length is 32000 tokens. However, your messages resulted in 40000 tokens.",
    'prompt is too long: 40000 tokens > 32000 maximum',
  ]) {
    test(`a prompt that is too long is reported after the other name: ${message.slice(0, 20)}`, async () => {
      const payloads = serve(rejected('Unknown parameter: max_tokens'), rejected(message))
      expect(String(await failure(other()))).toContain(message)
      expect(payloads).toHaveLength(2)
    })
  }

  test('works together with the retry without stream_options, in either order', async () => {
    const limit = rejected('max_tokens is not supported')
    for (const replies of [[limit, rejected()], [rejected(), limit]]) {
      const payloads = serve(...replies, ok)
      const provider = other()
      await collect(provider)
      await collect(provider)
      expect(payloads).toHaveLength(4)
      expect(names(payloads).slice(2)).toEqual(['max_completion_tokens', 'max_completion_tokens'])
    }
  })
})

describe('session on a chat completions server', () => {
  const big = 'x'.repeat(24_000)
  const readBig: Tool<object, string> = {
    name: 'Fetch',
    description: 'fetch',
    inputSchema: { type: 'object' },
    parse: () => ({ ok: true, value: {} }),
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    checkPermissions: async () => ({ behavior: 'allow', reason: 'mode' }),
    execute: async () => big,
    renderResult: (output) => output,
  }
  const call = (id: number, extra: object = {}) =>
    sse(
      { choices: [{ delta: { tool_calls: [{ index: 0, id: `c${id}`, function: { name: 'Fetch', arguments: `{"n":${id}}` } }] }, finish_reason: 'tool_calls' }] },
      ...(Object.keys(extra).length > 0 ? [{ choices: [], ...extra }] : []),
      '[DONE]',
    )

  async function run(over: Partial<CompactPolicy> = {}, tool = readBig, extra: Partial<SessionRecord> = {}) {
    const store = createMemoryStore()
    const session: SessionRecord = {
      id: crypto.randomUUID(), createdAt: 1, updatedAt: 1, cwd: import.meta.dir, model: 'm', permissionMode: 'default',
      compactGeneration: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, funding: 'byok', ...extra,
    }
    await store.createSession(session)
    const engine = await createSessionEngine({
      session, store, provider: chat(), tools: [tool],
      model: getModelProfile('m', { contextWindow: 32_000, prices: { input: 10, output: 20, cacheRead: 1 } }),
      compact: { ...defaultCompactPolicy(), protectLastMessages: 2, ...over },
      maxRounds: 60,
      askUser: async () => 'deny',
    })
    const events: StreamEvent[] = []
    const gen = engine.submitMessage('go')
    let next = await gen.next()
    for (; !next.done; next = await gen.next()) events.push(next.value)
    const messages: Message[] = (await store.loadSession(session.id)).messages
    const usage = { ...engine.session.usage }
    await engine.close()
    return { end: next.value, events, messages, usage }
  }

  test('compacts when the prompt is refused as too long under the second name of the limit', async () => {
    const payloads = serve(
      call(1),
      rejected("Unsupported parameter: 'max_completion_tokens' is not supported with this model."),
      rejected('prompt is too long: 40000 tokens > 32000 maximum'),
      rejected("Unsupported parameter: 'max_completion_tokens' is not supported with this model."),
      ok,
    )
    const { end, events } = await run()
    expect(end).toEqual({ reason: 'completed' })
    expect(events.filter((e) => e.type === 'compact')).toHaveLength(1)
    expect(payloads).toHaveLength(5)
  })

  test('compacts on the estimate when no usage is reported', async () => {
    const payloads = serve(...[1, 2, 3, 4, 5, 6].map((n) => call(n)), ok)
    const { end, events } = await run()
    expect(end).toEqual({ reason: 'completed' })
    const compactions = events.filter((e) => e.type === 'compact').length
    expect(compactions).toBeGreaterThanOrEqual(1)
    expect(compactions).toBeLessThan(6)
    expect(payloads).toHaveLength(7)
    for (const payload of payloads) expect(JSON.stringify(payload.messages).length).toBeLessThan(4 * 29_000)
  })

  describe('measured prompts that fit, with an estimate over the limit', () => {
    // Two large results stay in the protected tail while the todo note outgrows each small round.
    const toolWith = (later: number): Tool => ({
      ...readBig,
      parse: (value: unknown) => ({ ok: true, value }),
      execute: async (input: unknown) => {
        const { n } = input as { n: number }
        return 'x'.repeat(n === 8 || n === 9 ? 62_000 : n > 12 ? later : 40)
      },
    })
    const tool = toolWith(40)
    const todos = Array.from({ length: 8 }, (_, i) => ({
      id: String(i), status: 'pending' as const, text: `step ${i} implement and verify the thing ${'y'.repeat(40)}`,
    }))
    const measured = (payload: Payload) => ({
      usage: { prompt_tokens: Math.round(JSON.stringify(payload.messages).length / 6), completion_tokens: 20 },
    })
    const rounds = Array.from({ length: 40 }, (_, i) => (payload: Payload) => call(i + 1, measured(payload))())

    test('the turn completes', async () => {
      const payloads = serve(...rounds.slice(0, 25), ok)
      const { end, events } = await run({ protectLastMessages: 20 }, tool, { todos })
      expect(end).toEqual({ reason: 'completed' })
      expect(payloads).toHaveLength(26)
      expect(events.filter((e) => e.type === 'compact').length).toBeLessThanOrEqual(6)
    })

    test('a compaction that works at the limit is still made after earlier useless ones', async () => {
      for (const later of [3_000, 6_000, 9_000]) {
        const payloads = serve(...rounds, ok)
        const { end } = await run({ protectLastMessages: 20 }, toolWith(later), { todos })
        expect([later, end, payloads.length]).toEqual([later, { reason: 'completed' }, 41])
      }
    })

    /** Reports `size` tokens for every request, and refuses request number `refuseFrom` and later ones. */
    async function stay(size: number, refuseFrom = Infinity) {
      let n = 0
      let summaries = 0
      serve((payload) => {
        if (!payload.tools) {
          summaries += 1
          return sse(text('s'.repeat(3_000 + 200 * summaries)), stop(), '[DONE]')()
        }
        n += 1
        if (n >= refuseFrom) return rejected('maximum context length is 32000 tokens, your messages resulted in more')()
        const usage = { prompt_tokens: size, completion_tokens: 20 }
        return n > 30 ? sse(text('done'), stop(), { choices: [], usage }, '[DONE]')() : call(n, { usage })()
      })
      const { end } = await run({ protectLastMessages: 20, llmSummarize: true }, tool, { todos })
      return { end, requests: n, summaries }
    }

    test('a prompt that stays between the hard limit and the window is sent without a summary every round', async () => {
      const { end, requests, summaries } = await stay(30_000)
      expect([end, requests]).toEqual([{ reason: 'completed' }, 31])
      expect(summaries).toBeLessThanOrEqual(5)
    })

    test('a refusal there gets one recovery', async () => {
      const { end, requests } = await stay(30_000, 20)
      expect([end, requests]).toEqual([{ reason: 'context_full' }, 21])
    })

    test('a real overflow later still ends it', async () => {
      const overflow = rejected("This model's maximum context length is 32000 tokens. However, your messages resulted in 40000 tokens.")
      const payloads = serve(...rounds.slice(0, 15), overflow)
      const { end } = await run({ protectLastMessages: 20 }, tool, { todos })
      expect(end).toEqual({ reason: 'context_full' })
      expect(payloads).toHaveLength(17)
    })
  })

  test('a mostly cached prompt is measured and charged once', async () => {
    // Counting the 9,000 cached tokens twice would pass the threshold of 15,800.
    const usage = { prompt_tokens: 10_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 9_000 } }
    serve(call(1, { usage }), sse(text('done'), stop(), { choices: [], usage }, '[DONE]'))
    const result = await run()
    expect(result.events.filter((e) => e.type === 'compact')).toEqual([])
    expect(result.usage).toEqual({ input: 2_000, output: 200, cacheRead: 18_000, cacheWrite: 0 })
    const stored = result.messages.flatMap((m) => (m.role === 'assistant' && m.usage ? [m.usage] : []))
    expect(stored).toEqual([1, 2].map(() => ({ input: 1_000, output: 100, cacheRead: 9_000, cacheWrite: 0 })))
  })
})
