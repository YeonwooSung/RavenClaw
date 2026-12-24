/**
 * What the vendors document about a request, for the wire contract tests. The page named beside a rule says so, except
 * where a comment gives an API error as the source. Those texts come from error reports, not from the pages. The pages
 * were read on 2026-12-24.
 */

const CLAUDE = 'https://platform.claude.com/docs/en'
const OPENAI = 'https://developers.openai.com/api'
const MESSAGES = `${CLAUDE}/api/messages/create`
const TOOL_CALLS = `${CLAUDE}/agents-and-tools/tool-use/handle-tool-calls`
const THINKING = `${CLAUDE}/build-with-claude/thinking/reference/blocks#send-thinking-blocks-back`
const CHAT = `${OPENAI}/reference/resources/chat/subresources/completions/methods/create`
const RESPONSES = `${OPENAI}/reference/resources/responses/methods/create`
const FUNCTIONS = `${OPENAI}/docs/guides/function-calling`

export const RULES = {
  'body is JSON': MESSAGES,
  // Anthropic Messages. The page shows only histories that begin with a user message and no longer says it in words.
  'first message is user': MESSAGES,
  'last message is user': `${CLAUDE}/api/errors#prefill-not-supported`,
  'role is user or assistant': MESSAGES,
  'max_tokens is set': MESSAGES,
  'tool_use is answered in the next message': TOOL_CALLS,
  'tool_result answers the previous message': TOOL_CALLS,
  'one tool_result per tool_use': TOOL_CALLS,
  'tool_result comes first': TOOL_CALLS,
  'tool_use id is unique': TOOL_CALLS,
  'tool_use id has allowed characters': MESSAGES,
  'tool_use name has 1 to 200 characters': MESSAGES,
  'tool_use input is an object': MESSAGES,
  // TextBlockParam.text has minLength 1, also in `system` and inside a tool_result. That whitespace alone is refused
  // too is not on the page. It is the text of the API error "text content blocks must contain non-whitespace text".
  'text block is not blank': MESSAGES,
  // Not on the page either. The API error is "all messages must have non-empty content except for the optional final
  // assistant message", and the rule above forbids that last one.
  'message content is not empty': MESSAGES,
  'at most 4 cache breakpoints': `${CLAUDE}/build-with-claude/prompt-caching`,
  'no cache breakpoint on thinking': THINKING,
  'thinking has its signature': `${CLAUDE}/build-with-claude/thinking-troubleshooting#errors`,
  'thinking is in an assistant message': THINKING,
  'Claude tool name matches the pattern': `${CLAUDE}/agents-and-tools/tool-use/define-tools`,
  'input_schema has type object': MESSAGES,
  // Chat Completions.
  'messages is not empty': CHAT,
  'include_usage is set': CHAT,
  'tool call is answered': FUNCTIONS,
  'tool message answers an earlier call': CHAT,
  // The guide only shows this order. The API error says it: "An assistant message with 'tool_calls' must be followed
  // by tool messages responding to each 'tool_call_id'".
  'tool messages follow their call directly': FUNCTIONS,
  // The page calls it deprecated, and names `max_completion_tokens` for the o-series models.
  'max_tokens is not used': CHAT,
  'tool call id is unique': CHAT,
  'arguments are a JSON object': FUNCTIONS,
  'content or tool_calls is set': CHAT,
  'content parts are not an empty list': CHAT,
  'function name matches the pattern': CHAT,
  // Responses.
  'function_call_output matches an earlier function_call': `${OPENAI}/docs/guides/migrate-to-responses`,
  'function_call is answered': FUNCTIONS,
  'call_id is unique': RESPONSES,
  'call_id has 1 to 64 characters': RESPONSES,
  'max_output_tokens is at least 16': RESPONSES,
} as const

export type Rule = keyof typeof RULES

export interface Violation {
  rule: Rule
  /** Where in the body, such as `messages[3].content[0]`. */
  at: string
  detail: string
}

type Json = Record<string, unknown>
type Report = (rule: Rule, at: string, detail: string) => void

export function describeViolation({ rule, at, detail }: Violation): string {
  return `rule "${rule}" broken at ${at}: ${detail} (${RULES[rule]})`
}

function record(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined
}

function records(value: unknown): Json[] {
  return Array.isArray(value) ? value.map((item) => record(item) ?? {}) : []
}

function show(value: unknown): string {
  const text = JSON.stringify(value) ?? 'undefined'
  return text.length <= 120 ? text : `${text.slice(0, 117)}...`
}

function check(run: (report: Report) => void): Violation[] {
  const found: Violation[] = []
  run((rule, at, detail) => found.push({ rule, at, detail }))
  return found
}

function isJsonObject(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    return record(JSON.parse(value)) !== undefined
  } catch {
    return false
  }
}

interface PlacedBlock {
  block: Json
  at: string
}

/** A `string` is shorthand for one text block. */
function contentBlocks(content: unknown, at: string): PlacedBlock[] {
  if (typeof content === 'string') return [{ block: { type: 'text', text: content }, at }]
  return records(content).map((block, i) => ({ block, at: `${at}[${i}]` }))
}

export function checkAnthropicRequest(body: unknown): Violation[] {
  return check((report) => {
    const req = record(body) ?? {}
    const messages = records(req.messages)
    if (typeof req.max_tokens !== 'number') report('max_tokens is set', 'max_tokens', show(req.max_tokens))
    if (messages[0]?.role !== 'user') report('first message is user', 'messages[0]', `role is ${show(messages[0]?.role)}`)
    const last = messages.length - 1
    if (messages[last]?.role !== 'user') {
      report('last message is user', `messages[${last}]`, `role is ${show(messages[last]?.role)}`)
    }

    // The API combines consecutive messages of one role, so the turns alternate from here on.
    const turns: Array<{ role: unknown; at: string; blocks: PlacedBlock[] }> = []
    messages.forEach((msg, i) => {
      const at = `messages[${i}]`
      if (msg.role !== 'user' && msg.role !== 'assistant') {
        report('role is user or assistant', at, `role is ${show(msg.role)}`)
      }
      const blocks = contentBlocks(msg.content, `${at}.content`)
      if (blocks.length === 0) report('message content is not empty', at, show(msg))
      const turn = turns.at(-1)
      if (turn?.role === msg.role) turn?.blocks.push(...blocks)
      else turns.push({ role: msg.role, at, blocks })
    })

    let breakpoints = req.cache_control ? 1 : 0
    const inspect = ({ block, at }: PlacedBlock): void => {
      if (block.cache_control) {
        breakpoints += 1
        if (block.type === 'thinking') report('no cache breakpoint on thinking', at, show(block))
      }
      if (block.type === 'text' && (typeof block.text !== 'string' || block.text.trim() === '')) {
        report('text block is not blank', at, show(block))
      }
    }
    for (const placed of contentBlocks(req.system, 'system')) inspect(placed)

    const seen = new Set<unknown>()
    turns.forEach((turn, t) => {
      const uses = turn.blocks.filter(({ block }) => block.type === 'tool_use')
      const results = turn.blocks.filter(({ block }) => block.type === 'tool_result')
      const before = t === 0 ? [] : (turns[t - 1]?.blocks ?? []).filter(({ block }) => block.type === 'tool_use')
      const asked = new Set(before.map(({ block }) => block.id))
      const answered = new Set<unknown>()

      let other = false
      for (const placed of turn.blocks) {
        const { block, at } = placed
        inspect(placed)
        if (block.type !== 'tool_result') other = true
        else if (other) report('tool_result comes first', at, 'another block stands before it in the user message')
        if (block.type === 'thinking') {
          if (turn.role !== 'assistant') report('thinking is in an assistant message', at, show(block))
          if (typeof block.signature !== 'string' || block.signature === '') {
            report('thinking has its signature', at, show(block))
          }
        }
      }
      for (const { block, at } of results) {
        const id = block.tool_use_id
        if (turn.role !== 'user' || !asked.has(id)) {
          report('tool_result answers the previous message', at, `no tool_use ${show(id)} there`)
        }
        if (answered.has(id)) report('one tool_result per tool_use', at, `second result for ${show(id)}`)
        answered.add(id)
        if (Array.isArray(block.content)) contentBlocks(block.content, `${at}.content`).forEach(inspect)
      }
      for (const { block, at } of before) {
        if (!answered.has(block.id)) {
          report('tool_use is answered in the next message', at, `no tool_result for ${show(block.id)} in ${turn.at}`)
        }
      }
      for (const { block, at } of uses) {
        if (seen.has(block.id)) report('tool_use id is unique', at, `${show(block.id)} was used before`)
        seen.add(block.id)
        if (typeof block.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(block.id)) {
          report('tool_use id has allowed characters', at, show(block.id))
        }
        if (typeof block.name !== 'string' || block.name.length < 1 || block.name.length > 200) {
          report('tool_use name has 1 to 200 characters', at, show(block.name))
        }
        if (!record(block.input)) report('tool_use input is an object', at, show(block.input))
        if (t === turns.length - 1) {
          report('tool_use is answered in the next message', at, `no message follows ${show(block.id)}`)
        }
      }
    })

    records(req.tools).forEach((tool, i) => {
      if (tool.cache_control) breakpoints += 1
      if (typeof tool.name !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(tool.name)) {
        report('Claude tool name matches the pattern', `tools[${i}].name`, show(tool.name))
      }
      if (record(tool.input_schema)?.type !== 'object') {
        report('input_schema has type object', `tools[${i}].input_schema`, `${show(tool.name)}: ${show(tool.input_schema)}`)
      }
    })
    if (breakpoints > 4) report('at most 4 cache breakpoints', 'cache_control', `${breakpoints} are set`)
  })
}

export function checkChatRequest(body: unknown): Violation[] {
  return check((report) => {
    const req = record(body) ?? {}
    const messages = records(req.messages)
    if (messages.length === 0) report('messages is not empty', 'messages', show(req.messages))
    if (req.stream !== true || record(req.stream_options)?.include_usage !== true) {
      report('include_usage is set', 'stream_options', show(req.stream_options))
    }
    if (req.max_tokens !== undefined) report('max_tokens is not used', 'max_tokens', show(req.max_tokens))

    const open = new Map<unknown, string>()
    const calls = new Set<unknown>()
    messages.forEach((msg, i) => {
      const at = `messages[${i}]`
      const toolCalls = records(msg.tool_calls)
      if (msg.role !== 'tool' && open.size > 0) {
        report('tool messages follow their call directly', at, `${show([...open.keys()])} not answered before it`)
      }
      if (typeof msg.content !== 'string' && !Array.isArray(msg.content) && toolCalls.length === 0) {
        report('content or tool_calls is set', at, show(msg))
      }
      if (Array.isArray(msg.content) && msg.content.length === 0) {
        report('content parts are not an empty list', at, show(msg))
      }
      toolCalls.forEach((call, j) => {
        const place = `${at}.tool_calls[${j}]`
        if (calls.has(call.id)) report('tool call id is unique', place, `${show(call.id)} was used before`)
        calls.add(call.id)
        open.set(call.id, place)
        const args = record(call.function)?.arguments
        if (!isJsonObject(args)) report('arguments are a JSON object', place, show(args))
      })
      if (msg.role !== 'tool') return
      if (!calls.has(msg.tool_call_id)) {
        report('tool message answers an earlier call', at, `no call ${show(msg.tool_call_id)} before it`)
      }
      open.delete(msg.tool_call_id)
    })
    for (const [id, at] of open) report('tool call is answered', at, `no tool message for ${show(id)}`)

    records(req.tools).forEach((tool, i) => {
      const name = record(tool.function)?.name
      if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
        report('function name matches the pattern', `tools[${i}].function.name`, show(name))
      }
    })
  })
}

export function checkResponsesRequest(body: unknown): Violation[] {
  return check((report) => {
    const req = record(body) ?? {}
    const limit = req.max_output_tokens
    if (typeof limit === 'number' && limit < 16) {
      report('max_output_tokens is at least 16', 'max_output_tokens', show(limit))
    }
    const open = new Map<unknown, string>()
    const calls = new Set<unknown>()
    records(req.input).forEach((item, i) => {
      const at = `input[${i}]`
      if (item.type !== 'function_call' && item.type !== 'function_call_output') return
      const id = item.call_id
      if (typeof id !== 'string' || id.length < 1 || id.length > 64) {
        report('call_id has 1 to 64 characters', at, show(id))
      }
      if (item.type === 'function_call_output') {
        if (!calls.has(id)) {
          report('function_call_output matches an earlier function_call', at, `no call ${show(id)} before it`)
        }
        open.delete(id)
        return
      }
      if (calls.has(id)) report('call_id is unique', at, `${show(id)} was used before`)
      calls.add(id)
      open.set(id, at)
      if (!isJsonObject(item.arguments)) report('arguments are a JSON object', at, show(item.arguments))
    })
    for (const [id, at] of open) report('function_call is answered', at, `no function_call_output for ${show(id)}`)
  })
}
