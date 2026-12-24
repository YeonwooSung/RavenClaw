import { afterEach, describe, expect, test } from 'bun:test'
import { MAX_CLEARS_IN_A_ROW, PrefixCheck } from './wire-contract-prefix.ts'
import {
  checkAnthropicRequest,
  checkChatRequest,
  checkResponsesRequest,
  RULES,
  type Rule,
  type Violation,
} from './wire-contract-rules.ts'
import { MockVendors, VENDORS, type Reply, type VendorName } from './wire-contract-vendor.ts'

type Json = Record<string, unknown>
type Case = [rule: Rule, at: string, body: Json]

const user = (content: unknown): Json => ({ role: 'user', content })
const assistant = (content: unknown): Json => ({ role: 'assistant', content })
const text = (value: string, extra: Json = {}): Json => ({ type: 'text', text: value, ...extra })
const cached = { cache_control: { type: 'ephemeral' } }

const use = (id: string, extra: Json = {}): Json => ({ type: 'tool_use', id, name: 'Read', input: {}, ...extra })
const result = (id: string, content: unknown = 'ok'): Json => ({ type: 'tool_result', tool_use_id: id, content })
const claude = (messages: Json[], extra: Json = {}): Json => ({ max_tokens: 10, messages, ...extra })
const ask = user([text('hi')])

const anthropicGood: Json[] = [
  claude([user('hi')]),
  claude([
    ask,
    assistant([{ type: 'thinking', thinking: '', signature: 's' }, text('ok'), use('a'), use('b')]),
    user([result('b', ''), result('a', [text('x')])]),
    user([text('and?')]),
  ], {
    system: [text('one', cached), text('two', cached)],
    tools: [{ name: 'Read', input_schema: { type: 'object' }, ...cached }],
  }),
]

const anthropicBad: Case[] = [
  ['max_tokens is set', 'max_tokens', { messages: [ask] }],
  ['first message is user', 'messages[0]', claude([assistant([text('a')]), ask])],
  ['last message is user', 'messages[1]', claude([ask, assistant([text('a')])])],
  ['role is user or assistant', 'messages[1]', claude([ask, { role: 'tool', content: 'x' }, ask])],
  ['tool_use is answered in the next message', 'messages[1].content[1]',
    claude([ask, assistant([use('a'), use('b')]), user([result('a')])])],
  ['tool_use is answered in the next message', 'messages[1].content[0]',
    claude([ask, assistant([use('a')]), ask, assistant([text('x')]), user([result('a')])])],
  ['tool_use is answered in the next message', 'messages[1].content[0]', claude([ask, assistant([use('a')])])],
  ['tool_result answers the previous message', 'messages[0].content[0]', claude([user([result('a')])])],
  ['tool_result answers the previous message', 'messages[4].content[0]',
    claude([ask, assistant([use('a')]), user([result('a')]), assistant([text('x')]), user([result('a')])])],
  ['one tool_result per tool_use', 'messages[2].content[1]',
    claude([ask, assistant([use('a')]), user([result('a'), result('a')])])],
  ['tool_result comes first', 'messages[2].content[1]',
    claude([ask, assistant([use('a')]), user([text('x'), result('a')])])],
  // Two user messages count as one.
  ['tool_result comes first', 'messages[3].content[0]',
    claude([ask, assistant([use('a')]), ask, user([result('a')])])],
  ['tool_use id is unique', 'messages[3].content[0]',
    claude([ask, assistant([use('a')]), user([result('a')]), assistant([use('a')]), user([result('a')])])],
  ['tool_use id has allowed characters', 'messages[1].content[0]',
    claude([ask, assistant([use('a.b')]), user([result('a.b')])])],
  ['tool_use name has 1 to 200 characters', 'messages[1].content[0]',
    claude([ask, assistant([use('a', { name: '' })]), user([result('a')])])],
  ['tool_use input is an object', 'messages[1].content[0]',
    claude([ask, assistant([use('a', { input: '{}' })]), user([result('a')])])],
  ['text block is not blank', 'messages[0].content[1]', claude([user([text('a'), text('')])])],
  ['text block is not blank', 'messages[0].content', claude([user('')])],
  ['text block is not blank', 'system[0]', claude([ask], { system: [text('')] })],
  ['text block is not blank', 'messages[2].content[0].content[0]',
    claude([ask, assistant([use('a')]), user([result('a', [text('')])])])],
  ['text block is not blank', 'messages[1].content[0]',
    claude([ask, assistant([text('\n\n'), use('a')]), user([result('a')])])],
  ['message content is not empty', 'messages[1]', claude([ask, assistant([]), ask])],
  ['at most 4 cache breakpoints', 'cache_control',
    claude([user([text('a', cached), text('b', cached), text('c', cached)])], {
      system: [text('s', cached)],
      tools: [{ name: 'Read', input_schema: { type: 'object' }, ...cached }],
    })],
  ['no cache breakpoint on thinking', 'messages[1].content[0]',
    claude([ask, assistant([{ type: 'thinking', thinking: '', signature: 's', ...cached }]), ask])],
  ['thinking has its signature', 'messages[1].content[0]',
    claude([ask, assistant([{ type: 'thinking', thinking: 'x' }]), ask])],
  ['thinking is in an assistant message', 'messages[0].content[0]',
    claude([user([{ type: 'thinking', thinking: 'x', signature: 's' }])])],
  ['Claude tool name matches the pattern', 'tools[0].name',
    claude([ask], { tools: [{ name: 'my.tool', input_schema: { type: 'object' } }] })],
  ['input_schema has type object', 'tools[1].input_schema',
    claude([ask], { tools: [{ name: 'a', input_schema: { type: 'object' } }, { name: 'b', input_schema: {} }] })],
]

const chat = (messages: Json[], extra: Json = {}): Json =>
  ({ stream: true, stream_options: { include_usage: true }, messages, ...extra })
const chatCall = (id: string, args: unknown = '{}'): Json =>
  ({ id, type: 'function', function: { name: 'Read', arguments: args } })
const called = (...list: Json[]): Json => ({ role: 'assistant', content: null, tool_calls: list })
const answer = (id: string): Json => ({ role: 'tool', tool_call_id: id, content: 'ok' })

const chatGood: Json[] = [
  chat([user('hi'), called(chatCall('a'), chatCall('b')), answer('b'), answer('a')], {
    tools: [{ type: 'function', function: { name: 'Read', parameters: { type: 'object' } } }],
  }),
]

const chatBad: Case[] = [
  ['messages is not empty', 'messages', chat([])],
  ['include_usage is set', 'stream_options', { stream: true, messages: [user('hi')] }],
  ['tool call is answered', 'messages[1].tool_calls[1]',
    chat([user('hi'), called(chatCall('a'), chatCall('b')), answer('a')])],
  ['tool message answers an earlier call', 'messages[1]', chat([user('hi'), answer('a')])],
  ['tool message answers an earlier call', 'messages[1]', chat([user('hi'), answer('a'), called(chatCall('a')), answer('a')])],
  ['tool messages follow their call directly', 'messages[2]',
    chat([user('hi'), called(chatCall('a')), user('x'), answer('a')])],
  ['tool messages follow their call directly', 'messages[3]',
    chat([user('hi'), called(chatCall('a'), chatCall('b')), answer('a'), assistant('x'), answer('b')])],
  ['max_tokens is not used', 'max_tokens', chat([user('hi')], { max_tokens: 10 })],
  ['tool call id is unique', 'messages[1].tool_calls[1]',
    chat([user('hi'), called(chatCall('a'), chatCall('a')), answer('a')])],
  ['arguments are a JSON object', 'messages[1].tool_calls[0]', chat([user('hi'), called(chatCall('a', '{"x":')), answer('a')])],
  ['arguments are a JSON object', 'messages[1].tool_calls[0]', chat([user('hi'), called(chatCall('a', {})), answer('a')])],
  ['content or tool_calls is set', 'messages[1]', chat([user('hi'), assistant(null), user('x')])],
  ['content parts are not an empty list', 'messages[0]', chat([user([])])],
  ['function name matches the pattern', 'tools[0].function.name',
    chat([user('hi')], { tools: [{ type: 'function', function: { name: 'x'.repeat(65) } }] })],
]

const input = (items: Json[], extra: Json = {}): Json => ({ stream: true, input: items, ...extra })
const fnCall = (call_id: string, args: unknown = '{}'): Json =>
  ({ type: 'function_call', call_id, name: 'Read', arguments: args })
const fnOutput = (call_id: string): Json => ({ type: 'function_call_output', call_id, output: 'ok' })

const responsesGood: Json[] = [input([user('hi'), fnCall('a'), fnCall('b'), fnOutput('b'), fnOutput('a')])]

const responsesBad: Case[] = [
  ['function_call_output matches an earlier function_call', 'input[1]', input([user('hi'), fnOutput('a')])],
  ['function_call_output matches an earlier function_call', 'input[0]', input([fnOutput('a'), fnCall('a'), fnOutput('a')])],
  ['function_call is answered', 'input[1]', input([user('hi'), fnCall('a')])],
  ['call_id is unique', 'input[1]', input([fnCall('a'), fnCall('a'), fnOutput('a')])],
  ['call_id has 1 to 64 characters', 'input[0]', input([fnCall('x'.repeat(65)), fnOutput('x'.repeat(65))])],
  ['arguments are a JSON object', 'input[0]', input([fnCall('a', '[]'), fnOutput('a')])],
  ['max_output_tokens is at least 16', 'max_output_tokens', input([user('hi')], { max_output_tokens: 15 })],
]

const suites: Array<[VendorName, (body: unknown) => Violation[], Json[], Case[]]> = [
  ['anthropic', checkAnthropicRequest, anthropicGood, anthropicBad],
  ['chat', checkChatRequest, chatGood, chatBad],
  ['responses', checkResponsesRequest, responsesGood, responsesBad],
]

for (const [vendor, check, good, bad] of suites) {
  describe(`${vendor} rules`, () => {
    test('accept valid requests', () => {
      for (const body of good) expect(check(body)).toEqual([])
    })
    bad.forEach(([rule, at, body], i) => {
      test(`${i + 1}: ${rule}`, () => {
        expect(check(body).map((found) => [found.rule, found.at])).toContainEqual([rule, at])
      })
    })
  })
}

test('every rule has a known-bad request', () => {
  const covered = new Set(suites.flatMap(([, , , bad]) => bad.map(([rule]) => rule)))
  // The mock reports this one itself, below.
  covered.add('body is JSON')
  expect(Object.keys(RULES).filter((rule) => !covered.has(rule as Rule))).toEqual([])
})

describe('mock vendors', () => {
  const post = (mock: MockVendors, vendor: VendorName, body: unknown): Promise<Response> =>
    mock.fetch(VENDORS[vendor].url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })
  let calls = 0
  const reply = (): Reply => {
    calls += 1
    return { text: 'hi' }
  }
  afterEach(() => {
    calls = 0
  })

  test('answers a broken rule with a 400 in the shape of the vendor, and names the rule and the message', async () => {
    const mock = new MockVendors(reply)
    const claudeError = await post(mock, 'anthropic', claude([ask, assistant([text('a')])]))
    expect(claudeError.status).toBe(400)
    expect(await claudeError.json()).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } })
    const chatError = await post(mock, 'chat', chat([user('hi'), answer('a')]))
    expect(chatError.status).toBe(400)
    expect(await chatError.json()).toMatchObject({ error: { type: 'invalid_request_error', param: null, code: null } })
    expect((await post(mock, 'responses', '{')).status).toBe(400)
    expect(calls).toBe(0)
    expect(() => mock.assertClean()).toThrow('anthropic request 0: rule "last message is user" broken at messages[1]')
    expect(() => mock.assertClean()).toThrow('chat request 1: rule "tool message answers an earlier call" broken at messages[1]')
    expect(() => mock.assertClean()).toThrow('rule "body is JSON"')
  })

  test('refuses an unknown URL and remembers it', async () => {
    const mock = new MockVendors(reply)
    await expect(mock.fetch('https://example.com/v1/messages')).rejects.toThrow('does not know')
    expect(() => mock.assertClean()).toThrow('https://example.com/v1/messages')
  })
})

describe('the prefix of a conversation', () => {
  const user = (...texts: string[]) => ({ role: 'user', content: texts.map((text) => ({ type: 'text', text })) })
  const send = (check: PrefixCheck, index: number, messages: unknown[], over: Record<string, unknown> = {}) =>
    check.check({ vendor: 'anthropic', body: { model: 'm', system: 'rules', tools: [{ name: 'Read' }], messages, ...over } }, index)

  test('may only grow, whatever the breakpoints are', () => {
    const check = new PrefixCheck(false)
    expect(send(check, 0, [{ role: 'user', content: [{ type: 'text', text: 'go', ...cached }] }])).toEqual([])
    expect(send(check, 1, [user('go'), user('on')])).toEqual([])
    expect(send(check, 2, [user('go!'), user('on')])[0]).toStartWith('request 2 changes block 0 of request 1')
    expect(send(check, 3, [user('go!')])[0]).toStartWith('request 3 changes block 1 of request 2')
  })

  test('starts again after an allowed event, but not with other tools or another system prompt', () => {
    const check = new PrefixCheck(false)
    expect(send(check, 0, [user('a')])).toEqual([])
    check.allow('compaction')
    expect(send(check, 1, [user('b')])).toEqual([])
    // A compaction does not explain other tools.
    check.allow('compaction')
    expect(send(check, 2, [user('b')], { tools: [{ name: 'Grep' }] })).toEqual(['request 2: the tool list changed'])
    expect(send(check, 3, [user('b')], { tools: [{ name: 'Grep' }], system: 'other' })).toEqual(['request 3: the system prompt changed'])
    check.allow('tool list')
    expect(send(check, 4, [user('b')], { system: 'other' })).toEqual([])
    expect(send(check, 5, [user('b')], { system: 'other', model: 'm2', tools: [{ name: 'Glob' }] })).toEqual([])
  })

  test('clearing results in request after request is reported', () => {
    const results = (cleared: number) => Array.from({ length: 20 }, (_, i) => ({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: i < cleared ? '[cleared Read output]' : 'text' }],
    }))
    const check = new PrefixCheck(true)
    expect(send(check, 0, results(0))).toEqual([])
    for (let i = 1; i <= MAX_CLEARS_IN_A_ROW; i++) expect(send(check, i, results(i))).toEqual([])
    const next = MAX_CLEARS_IN_A_ROW + 1
    expect(send(check, next, results(next))[0]).toContain(`${next} requests in a row`)
    // A request without a clearing starts the count again.
    expect(send(check, next + 1, results(next))).toEqual([])
    expect(send(check, next + 2, results(next + 1))).toEqual([])
  })

  test('cleared results are allowed only where a compaction can be due', () => {
    const result = (content: string) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content }] })
    for (const mayClear of [true, false]) {
      const check = new PrefixCheck(mayClear)
      send(check, 0, [result('text')])
      expect(send(check, 1, [result('[cleared Read output]')])).toHaveLength(mayClear ? 0 : 1)
    }
  })
})
