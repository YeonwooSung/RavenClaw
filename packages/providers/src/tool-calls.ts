import type { ProviderChunk } from '@ravenclaw/core'

type ToolCallChunk = Extract<ProviderChunk, { type: 'tool_call' }>

/** Stop reasons that leave the last call half written. */
const CUT_OFF = /max_.*token|length|context_window|incomplete|failed|refusal|content_filter|error|abort|cancel/i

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

  chunk(): ToolCallChunk {
    const call = { type: 'tool_call' as const, id: this.id, name: this.name }
    if (this.input !== undefined) return { ...call, input: this.input }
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

  /** The rest, once the stop reason is known. A call that was cut off is dropped. */
  *finish(stopReason: string | null): Generator<ToolCallChunk> {
    const finished = stopReason !== null && stopReason !== '' && !CUT_OFF.test(stopReason)
    while (this.next < this.calls.length) {
      const call = this.calls[this.next]
      this.next += 1
      if (!call || call.id === '' || call.name === '') continue
      if (call.input !== undefined || (finished && call.ended)) yield call.chunk()
    }
  }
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
