import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import type { Provider, ProviderChunk } from '@ravenclaw/core'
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
          ? [{ type: 'response.incomplete', response: { status: 'incomplete' } }]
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

  test('a stream cut by a filter or an error does not run a half-written call', async () => {
    for (const reason of ['content_filter', 'error']) {
      const chunks = await run(provider(), [
        delta({ index: 0, id: 'a', function: { name: 'Read', arguments: '' } }),
        { choices: [{ delta: {}, finish_reason: reason }] },
        '[DONE]',
      ])
      expect(toolCalls(chunks)).toEqual([])
    }
  })
})
