import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createMemoryStore, createSessionEngine, getModelProfile } from '@ravenclaw/core'
import type { Provider, ProviderChunk, SessionRecord, Tool } from '@ravenclaw/core'
import { AnthropicMessagesProvider } from './anthropic'
import { OpenAICompatProvider } from './openai-compat'
import { OpenAIResponsesProvider } from './responses'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

type Json = Record<string, unknown>
type ToolCall = Extract<ProviderChunk, { type: 'tool_call' }>

async function run(provider: Provider, events: Array<Json | string>): Promise<ProviderChunk[]> {
  const body = events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('')
  globalThis.fetch = (async () => new Response(body)) as unknown as typeof fetch
  const out: ProviderChunk[] = []
  const req = {
    model: 'm',
    system: [],
    messages: [{ id: 'u', role: 'user' as const, blocks: [{ type: 'text' as const, text: 'hi' }], createdAt: 1 }],
    tools: [],
    maxTokens: 64,
  }
  for await (const chunk of provider.stream(req, new AbortController().signal)) out.push(chunk)
  return out
}

function toolCalls(chunks: ProviderChunk[]): ToolCall[] {
  return chunks.filter((c): c is ToolCall => c.type === 'tool_call')
}

interface Call {
  id: string
  name?: string
  /** Argument text, one entry per delta. */
  args: string[]
  /** False when the stream never says that this call ended. */
  ended?: boolean
}
type Stop = 'normal' | 'limit' | 'broken'

interface Adapter {
  name: string
  provider: () => Provider
  events: (calls: Call[], stop: Stop) => Array<Json | string>
}

const adapters: Adapter[] = [
  {
    name: 'anthropic',
    provider: () => new AnthropicMessagesProvider({ apiKey: 'k' }),
    events: (calls, stop) => [
      ...calls.flatMap((call, index) => [
        {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: call.id, name: call.name ?? 'T', input: {} },
        },
        ...call.args.map((partial_json) => ({
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json },
        })),
        ...(call.ended === false ? [] : [{ type: 'content_block_stop', index }]),
      ]),
      ...(stop === 'broken'
        ? []
        : [
            { type: 'message_delta', delta: { stop_reason: stop === 'limit' ? 'max_tokens' : 'tool_use' } },
            { type: 'message_stop' },
          ]),
    ],
  },
  {
    name: 'openai-compat',
    provider: () => new OpenAICompatProvider({ apiKey: 'k' }),
    events: (calls, stop) => [
      ...calls.flatMap((call, index) => [
        delta({ index, id: call.id, function: { name: call.name ?? 'T', arguments: '' } }),
        ...call.args.map((args) => delta({ index, function: { arguments: args } })),
      ]),
      ...(stop === 'broken'
        ? []
        : [{ choices: [{ delta: {}, finish_reason: stop === 'limit' ? 'length' : 'tool_calls' }] }, '[DONE]']),
    ],
  },
  {
    name: 'responses',
    provider: () => new OpenAIResponsesProvider({ apiKey: 'k' }),
    events: (calls, stop) => [
      ...calls.flatMap((call) => {
        const item = { type: 'function_call', id: `fc_${call.id}`, call_id: call.id, name: call.name ?? 'T' }
        const args = call.args.join('')
        return [
          { type: 'response.output_item.added', item: { ...item, arguments: '' } },
          ...call.args.map((d) => ({
            type: 'response.function_call_arguments.delta',
            item_id: item.id,
            delta: d,
          })),
          ...(call.ended === false
            ? []
            : [
                { type: 'response.function_call_arguments.done', item_id: item.id, arguments: args },
                { type: 'response.output_item.done', item: { ...item, arguments: args } },
              ]),
        ]
      }),
      ...(stop === 'broken'
        ? []
        : stop === 'limit'
          ? [{
              type: 'response.incomplete',
              response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
            }]
          : [{ type: 'response.completed', response: { status: 'completed' } }]),
    ],
  },
]

function delta(...calls: Json[]): Json {
  return { choices: [{ delta: { tool_calls: calls }, finish_reason: null }] }
}

describe.each(adapters.map((a) => [a.name, a] as const))('%s tool-call arguments', (_name, adapter) => {
  const stream = (calls: Call[], stop: Stop = 'normal') => run(adapter.provider(), adapter.events(calls, stop))

  test.each([[[]], [['']], [[' ', '\n\t']]])('empty arguments %j become {}', async (args) => {
    const chunks = await stream([{ id: 'a', name: 'ListDir', args }])
    expect(toolCalls(chunks)).toEqual([{ type: 'tool_call', id: 'a', name: 'ListDir', input: {} }])
    expect(chunks.at(-1)?.type).toBe('stop')
  })

  test('malformed arguments on a finished call are reported once with the raw text', async () => {
    const calls = toolCalls(await stream([{ id: 'a', args: ['{"path": ', 'oops}'] }]))
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ id: 'a', name: 'T', input: {}, parseError: { raw: '{"path": oops}' } })
    expect(calls[0]?.parseError?.message).toContain('not valid JSON')
  })

  test.each([
    ['"x"', 'a string'],
    ['12', 'a number'],
    ['[{}]', 'an array'],
    ['null', 'null'],
    ['true', 'a boolean'],
  ])('%s is not a tool input', async (raw, kind) => {
    const calls = toolCalls(await stream([{ id: 'a', args: [raw] }]))
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ input: {}, parseError: { raw } })
    expect(calls[0]?.parseError?.message).toContain(`JSON object, not ${kind}`)
  })

  test.each(['limit', 'broken'] as const)('a call that a %s stop cut off is dropped', async (stop) => {
    for (const args of [[], ['{"path": "a'], ['12']]) {
      for (const ended of [true, false]) {
        const chunks = await stream([{ id: 'a', args: ['{"n":1}'] }, { id: 'b', args, ended }], stop)
        expect(toolCalls(chunks)).toEqual([{ type: 'tool_call', id: 'a', name: 'T', input: { n: 1 } }])
        expect(chunks.at(-1)?.type).toBe('stop')
      }
    }
  })

  test('a call that never ended is reported after a normal stop', async () => {
    if (adapter.name === 'openai-compat') return // It has no per-call end event.
    for (const args of [[], ['{"path": "a']]) {
      const calls = toolCalls(await stream([{ id: 'a', args, ended: false }]))
      expect(calls).toHaveLength(1)
      expect(calls[0]?.parseError?.message).toContain('before the arguments were complete')
    }
  })

  test('calls keep the order the model wrote them in', async () => {
    const calls = toolCalls(
      await stream([
        { id: 'a', args: [] },
        { id: 'b', args: ['{"n":2}'] },
        { id: 'c', args: ['{'] },
        { id: 'd', args: ['{"n":4}'] },
      ]),
    )
    expect(calls.map((c) => [c.id, c.input, c.parseError !== undefined])).toEqual([
      ['a', {}, false],
      ['b', { n: 2 }, false],
      ['c', {}, true],
      ['d', { n: 4 }, false],
    ])
  })

  test('braces and quotes inside strings do not end the arguments early', async () => {
    const input = { text: 'a } b { "q" \\', list: [{ k: ']' }] }
    const args = [...JSON.stringify(input)]
    expect(toolCalls(await stream([{ id: 'a', args }]))).toEqual([
      { type: 'tool_call', id: 'a', name: 'T', input },
    ])
  })

  test('the argument text is not parsed again on every delta', async () => {
    const input = { text: 'z'.repeat(400), nested: { a: [{}, {}, {}] } }
    const parse = spyOn(JSON, 'parse')
    try {
      const calls = toolCalls(await stream([{ id: 'a', args: [...JSON.stringify(input)] }]))
      expect(calls[0]?.input).toEqual(input)
      // Every stream event starts with a key that names its envelope; the arguments start with text.
      const own = parse.mock.calls.filter(([text]) => String(text).startsWith('{"text":"z'))
      expect(own).toHaveLength(1)
    } finally {
      parse.mockRestore()
    }
  })
})

describe('Chat Completions calls without an index', () => {
  const finish = [{ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }, '[DONE]']
  const provider = () => new OpenAICompatProvider({ apiKey: 'k' })

  test('are kept apart when the id comes only in the first delta', async () => {
    const chunks = await run(provider(), [
      delta({ id: 'a', function: { name: 'Read', arguments: '{"path":' } }),
      delta({ function: { name: 'Read', arguments: '"1"}' } }),
      delta({ id: 'b', function: { name: 'Read', arguments: '{"path":' } }),
      delta({ function: { name: 'Read', arguments: '"2"}' } }),
      ...finish,
    ])
    expect(toolCalls(chunks)).toEqual([
      { type: 'tool_call', id: 'a', name: 'Read', input: { path: '1' } },
      { type: 'tool_call', id: 'b', name: 'Read', input: { path: '2' } },
    ])
  })

  test('are kept apart when interleaved deltas repeat the id', async () => {
    const chunks = await run(provider(), [
      delta(
        { id: 'a', function: { name: 'Read', arguments: '{"path":' } },
        { id: 'b', function: { name: 'Grep', arguments: '{"q":' } },
      ),
      delta({ id: 'a', function: { arguments: '"1"}' } }, { id: 'b', function: { arguments: '"2"}' } }),
      ...finish,
    ])
    expect(toolCalls(chunks)).toEqual([
      { type: 'tool_call', id: 'a', name: 'Read', input: { path: '1' } },
      { type: 'tool_call', id: 'b', name: 'Grep', input: { q: '2' } },
    ])
  })

  test('a server that leaves out only index 0 still gets one call per index', async () => {
    const chunks = await run(provider(), [
      delta({ id: 'a', function: { name: 'Read', arguments: '{"n":' } }),
      delta({ index: 1, id: 'b', function: { name: 'Read', arguments: '{"n":' } }),
      delta({ index: 0, function: { arguments: '1}' } }),
      delta({ index: 1, function: { arguments: '2}' } }),
      ...finish,
    ])
    expect(toolCalls(chunks).map((c) => [c.id, c.input])).toEqual([
      ['a', { n: 1 }],
      ['b', { n: 2 }],
    ])
  })

  test('start a new call when the name changes, the arguments were complete, or one delta lists two', async () => {
    const chunks = await run(provider(), [
      delta({ function: { name: 'Read', arguments: '{"n":' } }),
      delta({ function: { name: 'Read', arguments: '1}' } }),
      // The full arguments again are not a second call.
      delta({ function: { name: 'Read', arguments: '{"n":1}' } }),
      delta({ function: { name: 'Read', arguments: '{"n":2}' } }),
      delta({ function: { name: 'ListDir', arguments: '' } }, { function: { name: 'ListDir', arguments: '' } }),
      delta({ function: { name: 'Grep', arguments: '{"n":3}' } }),
      ...finish,
    ])
    const calls = toolCalls(chunks)
    expect(calls.map((c) => [c.name, c.input])).toEqual([
      ['Read', { n: 1 }],
      ['Read', { n: 2 }],
      ['ListDir', {}],
      ['ListDir', {}],
      ['Grep', { n: 3 }],
    ])
    // Chat Completions rejects ids over 40 characters.
    expect(calls.every((c) => /^[\w-]{1,40}$/.test(c.id))).toBe(true)
    expect(new Set(calls.map((c) => c.id)).size).toBe(5)
  })

  test('an id that arrives after the name belongs to the same call', async () => {
    const chunks = await run(provider(), [
      delta({ function: { name: 'Read', arguments: '' } }),
      delta({ id: 'a', function: { arguments: '{"n":1}' } }),
      ...finish,
    ])
    expect(toolCalls(chunks)).toEqual([{ type: 'tool_call', id: 'a', name: 'Read', input: { n: 1 } }])
  })
})

describe('Chat Completions tool calls', () => {
  const provider = () => new OpenAICompatProvider({ apiKey: 'k' })
  const end = (finish_reason: string) => [{ choices: [{ delta: {}, finish_reason }] }, '[DONE]']
  const call = (args: unknown, more: Json = {}) =>
    delta({ index: 0, id: 'a', ...more, function: { name: 'T', arguments: args } })

  test.each(['insufficient_system_resource', 'error', 'abort'])(
    'an unfinished call is reported, not run, after the stop reason %s',
    async (reason) => {
      for (const raw of ['', '{"path": "a']) {
        const message = `the reply ended (${reason}) before the arguments were complete`
        expect(toolCalls(await run(provider(), [call(raw), ...end(reason)]))).toEqual([
          { type: 'tool_call', id: 'a', name: 'T', input: {}, parseError: { message, raw } },
        ])
      }
      const whole = toolCalls(await run(provider(), [call('{"n":1}'), ...end(reason)]))
      expect(whole).toEqual([{ type: 'tool_call', id: 'a', name: 'T', input: { n: 1 } }])
    },
  )

  test('a filtered reply drops the unfinished call', async () => {
    expect(toolCalls(await run(provider(), [call(''), ...end('content_filter')]))).toEqual([])
  })

  test('[DONE] without a finish reason reports an unfinished call and keeps a complete one', async () => {
    for (const raw of ['', '{"path": "a']) {
      const second = { index: 1, id: 'b', function: { name: 'T', arguments: raw } }
      const calls = toolCalls(await run(provider(), [call('{"n":1}'), delta(second), '[DONE]']))
      expect(calls).toHaveLength(2)
      expect(calls[0]).toEqual({ type: 'tool_call', id: 'a', name: 'T', input: { n: 1 } })
      expect(calls[1]).toMatchObject({ id: 'b', input: {}, parseError: { raw } })
      expect(calls[1]?.parseError?.message).toContain('without a stop reason')
    }
  })

  test.each(['eos', 'eos_token'])('%s is a normal stop', async (reason) => {
    expect(toolCalls(await run(provider(), [call(''), ...end(reason)]))).toEqual([
      { type: 'tool_call', id: 'a', name: 'T', input: {} },
    ])
  })

  test('a plain stop finishes a call too', async () => {
    const calls = toolCalls(await run(provider(), [call('{oops}'), ...end('stop')]))
    expect(calls).toHaveLength(1)
    expect(calls[0]?.parseError?.message).toContain('not valid JSON')
    expect(toolCalls(await run(provider(), [call(''), ...end('stop')]))[0]).toEqual({
      type: 'tool_call', id: 'a', name: 'T', input: {},
    })
  })

  test('a new id on a used index starts a new call', async () => {
    const chunks = await run(provider(), [
      call('{"n":'),
      call('{"n":', { id: 'b' }),
      delta({ index: 0, function: { arguments: '2}' } }),
      delta({ index: 0, id: 'a', function: { arguments: '1}' } }),
      ...end('tool_calls'),
    ])
    expect(toolCalls(chunks).map((c) => [c.id, c.input])).toEqual([['a', { n: 1 }], ['b', { n: 2 }]])
  })

  test('arguments sent as an object are the input', async () => {
    expect(toolCalls(await run(provider(), [call({ n: 1 }), ...end('tool_calls')]))).toEqual([
      { type: 'tool_call', id: 'a', name: 'T', input: { n: 1 } },
    ])
  })

  test('a call without a name is reported', async () => {
    const chunks = await run(provider(), [
      delta({ index: 0, id: 'a', function: { arguments: '{}' } }),
      ...end('tool_calls'),
    ])
    expect(toolCalls(chunks)).toEqual([
      { type: 'tool_call', id: 'a', name: 'unknown', input: {}, parseError: { message: 'the call has no tool name', raw: '{}' } },
    ])
  })
})

describe('Chat Completions never runs a call with the arguments of another', () => {
  const finish = [{ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }, '[DONE]']
  const stream = (events: Json[]) => run(new OpenAICompatProvider({ apiKey: 'k' }), [...events, ...finish])
  type Two<T> = [T, T]
  const indexes: Record<string, Two<number | undefined>> = {
    'the same index': [0, 0],
    'their own index': [0, 1],
    'no index': [undefined, undefined],
    'index 0 left out': [undefined, 1],
    'an index on the first only': [0, undefined],
  }
  const ids: Record<string, Two<string | undefined>> = {
    'no ids': [undefined, undefined],
    'empty ids': ['', ''],
    'their own id': ['a', 'b'],
    'one id for both': ['a', 'a'],
    'an id on the first only': ['a', undefined],
    'an id on the second only': [undefined, 'b'],
  }
  const argKinds: Record<string, (n: number) => unknown[]> = {
    whole: (n) => [`{"n":${n}}`],
    split: (n) => ['{"n":', `${n}}`],
    'after an empty delta': (n) => ['', `{"n":${n}}`],
    'an object': (n) => [{ n }],
  }
  const firsts = ['full', 'empty'] as const
  const shapes = Object.keys(indexes).flatMap((index) =>
    Object.keys(ids).flatMap((id) => Object.keys(argKinds).flatMap((args) => firsts.map((first) => [index, id, args, first] as const))))

  test.each(shapes)('two calls with %s, %s, arguments %s, %s first call', async (indexKey, idKey, argKey, firstKind) => {
    for (const names of [['A', 'B'], ['A', 'AB'], ['A', 'A']]) {
      for (const repeatName of [false, true]) {
        const parts = [0, 1].map((k) =>
          (k === 0 && firstKind === 'empty' ? [''] : (argKinds[argKey]?.(k + 1) ?? [])).map((args, at) => {
            const index = indexes[indexKey]?.[k]
            const id = ids[idKey]?.[k]
            return {
              ...(index === undefined ? {} : { index }),
              ...(id === undefined ? {} : { id }),
              function: { ...(at === 0 || repeatName ? { name: names[k] } : {}), arguments: args },
            }
          }))
        const [first = [], second = []] = parts
        const streams = [[...first, ...second].map((part) => delta(part))]
        // One delta can list both calls when each is sent in one piece.
        if (first.length === 1 && second.length === 1) streams.push([delta(...first, ...second)])
        for (const events of streams) {
          const calls = toolCalls(await stream(events))
          const seen = JSON.stringify({ events, calls })
          expect(new Set(calls.map((c) => c.id)).size, seen).toBe(calls.length)
          const a = firstKind === 'empty' ? {} : { n: 1 }
          const grows = firstKind === 'empty' && names[1] === 'AB'
          if (grows) {
            // `A` then `AB` can be one growing name. The call that has arguments keeps its own name.
            expect(calls.at(-1), seen).toMatchObject({ name: 'AB', input: { n: 2 } })
            expect(calls.slice(0, -1).every((c) => c.name === 'A' && c.input !== null), seen).toBe(true)
          } else if (names[0] !== names[1]) {
            // Different names are always enough to tell the calls apart.
            expect(calls.map((c) => [c.name, c.input]), seen).toEqual([[names[0], a], [names[1], { n: 2 }]])
          } else {
            const inputs = calls.filter((c) => !c.parseError).map((c) => JSON.stringify(c.input))
            expect(inputs.every((i) => i === JSON.stringify(a) || i === '{"n":2}'), seen).toBe(true)
          }
        }
      }
    }
  })

  const forms = [{ index: 0 }, {}].flatMap((index) =>
    [[{}, {}], [{ id: 'a' }, {}], [{ id: 'a' }, { id: 'a' }]].map(([first, later]) => [index, first, later] as const))

  test.each(forms)('an empty call stays apart from the next name: %j %j %j', async (index, first, later) => {
    for (const [one, two] of [['ListDir', 'Read'], ['Web', 'Fetch'], ['functions.Read', 'Read']]) {
      const calls = toolCalls(await stream([
        delta({ ...index, ...first, function: { name: one, arguments: '' } }),
        delta({ ...index, ...later, function: { name: two, arguments: '{"n":2}' } }),
      ]))
      expect(calls.map((c) => [c.name, c.input])).toEqual([[one, {}], [two, { n: 2 }]])
      expect(calls[0]?.id).not.toBe(calls[1]?.id)
    }
  })

  test.each(forms)('a name that grows or repeats before the arguments is one call: %j %j %j', async (index, first, later) => {
    for (const names of [['Re', 'Read'], ['Read', 'Read'], ['Read', ''], ['Read', null]]) {
      const calls = toolCalls(await stream([
        delta({ ...index, ...first, function: { name: names[0], arguments: '' } }),
        delta({ ...index, ...later, function: { name: names[1], arguments: '' } }),
        delta({ ...index, ...later, function: { arguments: '{"n":1}' } }),
      ]))
      expect(calls.map((c) => [c.name, c.input])).toEqual([['Read', { n: 1 }]])
    }
  })

  test('a named delta with a new id starts a new call, even with the same name', async () => {
    for (const index of [{ index: 0 }, {}]) {
      const calls = toolCalls(await stream([
        delta({ ...index, function: { name: 'ListDir', arguments: '' } }),
        delta({ ...index, id: 'b', function: { name: 'ListDir', arguments: '{"n":2}' } }),
      ]))
      expect(calls.map((c) => c.input)).toEqual([{}, { n: 2 }])
      expect(calls[1]?.id).toBe('b')
    }
  })

  test.each([
    ['complete arguments', { arguments: '{"n":1}' }],
    ['cut off arguments', { arguments: '{"n":' }],
    ['an empty name and no arguments', { name: '' }],
  ])('a call without a name, with %s, does not take over the next id', async (_, first) => {
    for (const index of [{ index: 0 }, {}]) {
      const calls = toolCalls(await stream([
        delta({ ...index, id: 'a', function: first }),
        delta({ ...index, id: 'b', function: { name: 'B', arguments: '{"n":2}' } }),
      ]))
      expect(calls).toEqual([
        {
          type: 'tool_call',
          id: 'a',
          name: 'unknown',
          input: {},
          parseError: { message: 'the call has no tool name', raw: first.arguments ?? '' },
        },
        { type: 'tool_call', id: 'b', name: 'B', input: { n: 2 } },
      ])
    }
  })

  test.each(forms)('a name that comes after the first delta is the same call: %j %j %j', async (index, first, later) => {
    for (const [one, two] of [['', '{"n":1}'], ['{"n":', '1}'], ['{"n":1}', '']]) {
      const calls = toolCalls(await stream([
        delta({ ...index, ...first, function: { arguments: one } }),
        delta({ ...index, ...later, function: { name: 'Read', arguments: two } }),
      ]))
      expect(calls.map((c) => [c.name, c.input])).toEqual([['Read', { n: 1 }]])
      if ('id' in first) expect(calls[0]?.id).toBe('a')
    }
  })
})

describe('Responses tool calls', () => {
  const provider = () => new OpenAIResponsesProvider({ apiKey: 'k' })
  const item = { type: 'function_call', id: 'fc', call_id: 'a', name: 'T' }
  const added = { type: 'response.output_item.added', item: { ...item, arguments: '' } }

  test.each([
    [{ reason: 'max_output_tokens' }, 'max_output_tokens', false],
    [{ reason: 'content_filter' }, 'content_filter', false],
    [undefined, 'incomplete', true],
  ])('an incomplete reply with details %j stops with %s', async (details, reason, reported) => {
    const chunks = await run(provider(), [
      added,
      { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: details } },
    ])
    expect(chunks.at(-1)).toEqual({ type: 'stop', reason })
    expect(toolCalls(chunks).map((c) => c.parseError !== undefined)).toEqual(reported ? [true] : [])
  })

  test('arguments sent as an object are the input', async () => {
    const chunks = await run(provider(), [
      { type: 'response.output_item.done', item: { ...item, arguments: { n: 1 } } },
      { type: 'response.completed', response: { status: 'completed' } },
    ])
    expect(toolCalls(chunks)).toEqual([{ type: 'tool_call', id: 'a', name: 'T', input: { n: 1 } }])
  })

  test('a call cut off by the output limit gets the truncation handling and does not run', async () => {
    const touched: string[] = []
    const tool: Tool = {
      name: 'T',
      description: 't',
      inputSchema: { type: 'object' },
      parse: (input: unknown) => ({ ok: true as const, value: input }),
      isConcurrencySafe: () => true,
      isReadOnly: () => true,
      async checkPermissions() {
        touched.push('permission')
        return { behavior: 'allow' as const, reason: 'mode' as const }
      },
      async execute() {
        touched.push('execute')
        return 'ran'
      },
    }
    const limits: number[] = []
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      limits.push((JSON.parse(String(init?.body)) as { max_output_tokens: number }).max_output_tokens)
      const text = { type: 'response.output_text.delta', delta: limits.length === 1 ? 'half' : 'whole' }
      const events =
        limits.length === 1
          ? [text, added, {
              type: 'response.incomplete',
              response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
            }]
          : [text, { type: 'response.completed', response: { status: 'completed' } }]
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''))
    }) as unknown as typeof fetch

    const store = createMemoryStore()
    const session: SessionRecord = {
      id: 's', createdAt: 1, updatedAt: 1, cwd: import.meta.dir, model: 'm', permissionMode: 'default',
      compactGeneration: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, funding: 'byok',
    }
    await store.createSession(session)
    const engine = await createSessionEngine({
      session,
      provider: provider(),
      store,
      tools: [tool],
      model: { ...getModelProfile('m'), contextWindow: 32_000, reserveOutputTokens: 1_000 },
      compact: {
        enabled: false, autoCompactBuffer: 13_000, blockingBufferWhenManual: 0, protectLastMessages: 20,
        keepRecentFiles: 5, maxCharsPerRestoredFile: 5_000, maxCharsRestoredFilesTotal: 50_000,
        maxCharsPerRestoredSkill: 5_000, maxCharsRestoredSkillsTotal: 25_000, maxConsecutiveFailures: 3,
        llmSummarize: false,
      },
      maxRounds: 4,
      askUser: async () => 'deny',
    })
    const statuses: string[] = []
    const gen = engine.submitMessage('go')
    let next = await gen.next()
    for (; !next.done; next = await gen.next()) {
      if (next.value.type === 'status') statuses.push(next.value.message)
    }
    expect(next.value).toEqual({ reason: 'completed' })
    expect(statuses).toContain('output truncated; escalating')
    expect(limits).toEqual([1_000, 31_000])
    expect(touched).toEqual([])
    const stored = (await store.loadSession('s'))?.messages ?? []
    expect(stored.at(-1)?.blocks).toEqual([{ type: 'text', text: 'whole' }])
    await engine.close()
  })
})
