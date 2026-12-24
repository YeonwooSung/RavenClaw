import { isTruncatedStop, type ProviderChunk } from '@ravenclaw/core'

type ToolCallChunk = Extract<ProviderChunk, { type: 'tool_call' }>

/** Only after these is a call known to be finished, so that empty arguments mean none. */
const NORMAL_STOPS = new Set([
  'tool_calls', 'function_call', 'stop', 'tool_use', 'end_turn', 'stop_sequence', 'completed', 'eos', 'eos_token',
])
/** The provider withheld the rest of the reply. The turn ends as it does for a reply without calls. */
const WITHHELD_STOPS = new Set(['refusal', 'content_filter'])

/** One streamed call. Tracks nesting as text arrives, so the text is parsed when its object closes, not per delta. */
export class PendingToolCall {
  id = ''
  name = ''
  /** The provider said that this call is complete. */
  ended = false
  input: Record<string, unknown> | undefined
  private raw = ''
  private depth = 0
  private inString = false
  private escaped = false
  private balanced = false

  append(text: string): void {
    // Some servers send the whole arguments again at the end.
    if (this.input !== undefined) return
    this.raw += text
    if (this.balanced || !this.scan(text)) return
    this.balanced = true
    const parsed = parseArguments(this.raw)
    if ('input' in parsed) this.input = parsed.input
  }

  /** For events that carry the full text. An empty one says nothing that the deltas did not. */
  replace(text: string): void {
    if (this.input !== undefined || text === '') return
    this.raw = ''
    this.depth = 0
    this.inString = this.escaped = this.balanced = false
    this.append(text)
  }

  /** Nothing but an empty slot, which is not a call. */
  get blank(): boolean {
    return this.id === '' && this.name === '' && this.raw === ''
  }

  get hasArguments(): boolean {
    return this.raw.trim() !== ''
  }

  /** The arguments are complete, and this text is not a copy of them. */
  isPast(text: string): boolean {
    return this.input !== undefined && text.trim() !== '' && text !== this.raw
  }

  /** `cutOff` says why arguments that are not complete cannot be used, even if they are empty. */
  chunk(cutOff?: string): ToolCallChunk {
    const call = {
      type: 'tool_call' as const,
      // Chat Completions rejects ids over 40 characters.
      id: this.id || `call_${crypto.randomUUID().replaceAll('-', '')}`,
      name: this.name || 'unknown',
    }
    if (this.name === '') {
      return { ...call, input: {}, parseError: { message: 'the call has no tool name', raw: this.raw } }
    }
    if (this.input !== undefined) return { ...call, input: this.input }
    if (cutOff !== undefined) return { ...call, input: {}, parseError: { message: cutOff, raw: this.raw } }
    if (this.raw.trim() === '') return { ...call, input: {} }
    const parsed = parseArguments(this.raw)
    if ('input' in parsed) return { ...call, input: parsed.input }
    return { ...call, input: {}, parseError: { message: parsed.message, raw: this.raw } }
  }

  /** True once the outermost bracket has closed. */
  private scan(text: string): boolean {
    let closed = false
    for (let i = 0; i < text.length; i++) {
      const char = text[i]
      if (this.inString) {
        if (this.escaped) this.escaped = false
        else if (char === '\\') this.escaped = true
        else if (char === '"') this.inString = false
      } else if (char === '"') this.inString = true
      else if (char === '{' || char === '[') this.depth += 1
      else if (char === '}' || char === ']') {
        this.depth -= 1
        if (this.depth === 0) closed = true
      }
    }
    return closed
  }
}

/** The calls of one reply, handed out in the order the model wrote them. */
export class PendingToolCalls {
  private readonly calls: PendingToolCall[] = []
  private next = 0

  add(): PendingToolCall {
    const call = new PendingToolCall()
    this.calls.push(call)
    return call
  }

  /**
   * Calls whose arguments are a complete object. An empty or malformed call may still be cut off by the output
   * limit, so it waits for `finish`, and so do the calls after it.
   */
  *ready(): Generator<ToolCallChunk> {
    for (let call = this.calls[this.next]; call; call = this.calls[this.next]) {
      if (call.input === undefined || call.id === '' || call.name === '') return
      this.next += 1
      yield call.chunk()
    }
  }

  /**
   * The rest, once the reply is over. `closed` is false when the stream just broke off.
   * A call that cannot run is dropped only for a truncated, withheld or broken reply, which the loop handles.
   */
  *finish(stopReason: string | null, closed: boolean): Generator<ToolCallChunk> {
    const reason = (stopReason ?? '').toLowerCase()
    const normal = NORMAL_STOPS.has(reason)
    const drop = reason === '' ? !closed : isTruncatedStop(reason) || WITHHELD_STOPS.has(reason)
    const cutOff = reason === ''
      ? 'the reply ended without a stop reason, so the arguments may not be complete'
      : `the reply ended (${stopReason}) before the arguments were complete`
    while (this.next < this.calls.length) {
      const call = this.calls[this.next]
      this.next += 1
      if (!call || call.blank) continue
      if (drop && (call.input === undefined || call.name === '')) continue
      yield call.chunk(normal && call.ended ? undefined : cutOff)
    }
  }
}

/** Some servers send the arguments as an object instead of text. */
export function argumentText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  return value !== null && typeof value === 'object' ? JSON.stringify(value) : undefined
}

function parseArguments(raw: string): { input: Record<string, unknown> } | { message: string } {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { message: `arguments are not valid JSON: ${detail}` }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return { input: value as Record<string, unknown> }
  }
  const kind = value === null ? 'null' : Array.isArray(value) ? 'an array' : `a ${typeof value}`
  return { message: `arguments must be a JSON object, not ${kind}` }
}
