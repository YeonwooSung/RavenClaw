import type { WireRequest } from './wire-contract-vendor.ts'

/**
 * Anthropic caches a prompt as a prefix: tools, then system, then messages. A change anywhere makes everything after it
 * uncached (https://platform.claude.com/docs/en/build-with-claude/prompt-caching). So each request has to begin with
 * what the one before it sent. These are the only events that may break that.
 */
export type Rewrite = 'compaction' | 'cleared results' | 'rewind' | '/clear' | 'branch' | 'resume' | 'tool list'

type Json = Record<string, unknown>
interface Sent {
  index: number
  blocks: string[]
}

function withoutMarks(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutMarks)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, item]) => [key, withoutMarks(item)]),
  )
}

/** One line per content block, since the API combines consecutive messages of one role. */
export function sentBlocks(messages: unknown): string[] {
  return (messages as Array<{ role: string; content: unknown }>).flatMap(({ role, content }) =>
    (Array.isArray(content) ? content : [content]).map((block) => `${role} ${JSON.stringify(withoutMarks(block))}`))
}

/** Where `next` stops repeating `before`, or -1. */
export function firstChange(before: string[], next: string[]): number {
  return before.findIndex((block, at) => next[at] !== block)
}

const isCleared = (block: string | undefined): boolean =>
  block !== undefined && /"content":"\[cleared \w+ output\]/.test(block)

/**
 * A clearing should free enough for several requests. The random run had at most 1 in a row in 3,000 conversations, and
 * up to 4 with old results cleared before every request.
 */
export const MAX_CLEARS_IN_A_ROW = 2

export class PrefixCheck {
  readonly rewrites: Rewrite[] = []
  /** By model and system: a change of these starts another cache. */
  private sent = new Map<string, Sent>()
  private system: string | undefined
  private tools = new Map<unknown, string>()
  private cleared = false
  private clearsInARow = 0

  /** `mayClear`: whether the window is small enough for old results to be cleared. */
  constructor(private readonly mayClear: boolean) {}

  /** The next request may differ from the earlier ones. */
  allow(rewrite: Rewrite): void {
    this.rewrites.push(rewrite)
    this.sent.clear()
    if (rewrite === 'tool list') this.tools.clear()
  }

  /**
   * A new process builds the system prompt again. It reads the conversation from the store, which has neither the
   * cleared results nor `lostReply`, the text of a reply that was cut off.
   */
  resumed(lostReply: boolean): void {
    this.system = undefined
    this.tools.clear()
    if (lostReply || this.cleared) this.allow('resume')
    this.cleared = false
  }

  check({ vendor, body }: WireRequest, index: number): string[] {
    // The last round and a summary have no tools, so they share no cache with the conversation.
    if (vendor !== 'anthropic' || !(body.tools as Json[] | undefined)?.length) return []
    const problems: string[] = []
    const system = JSON.stringify(withoutMarks(body.system))
    if (this.system !== undefined && this.system !== system) problems.push(`request ${index}: the system prompt changed`)
    this.system = system
    const tools = JSON.stringify(body.tools)
    const known = this.tools.get(body.model)
    if (known !== undefined && known !== tools) problems.push(`request ${index}: the tool list changed`)
    this.tools.set(body.model, tools)

    const key = JSON.stringify([body.model, system])
    const blocks = sentBlocks(body.messages)
    const before = this.sent.get(key)
    const at = before ? firstChange(before.blocks, blocks) : -1
    const clears = this.mayClear && isCleared(blocks[at]) && !isCleared(before?.blocks[at])
    this.clearsInARow = clears ? this.clearsInARow + 1 : 0
    if (before && at >= 0) {
      if (clears) {
        this.rewrites.push('cleared results')
        this.cleared = true
        if (this.clearsInARow > MAX_CLEARS_IN_A_ROW) {
          problems.push(`request ${index}: ${this.clearsInARow} requests in a row cleared results`)
        }
      } else {
        problems.push(`request ${index} changes block ${at} of request ${before.index}: ` +
          `${before.blocks[at]?.slice(0, 200)} became ${blocks[at]?.slice(0, 200)}`)
      }
    }
    this.sent.set(key, { index, blocks })
    return problems
  }
}
