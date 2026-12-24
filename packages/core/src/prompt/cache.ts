import { createHash } from 'node:crypto'
import { isOverResultCap } from '../tools/read-lines'
import type { Message, MidTurnKind, SystemPart } from '../types'

/**
 * sha256 hex of each part as `tier\0text\0{1|0}` records joined by `\0`.
 * Breakpoint bit is `1` only when `cacheBreakpoint === true`.
 */
export function hashSystemParts(parts: SystemPart[]): string {
  const hash = createHash('sha256')
  for (const part of parts) {
    hash.update(part.tier)
    hash.update('\0')
    hash.update(part.text)
    hash.update('\0')
    hash.update(part.cacheBreakpoint === true ? '1' : '0')
    hash.update('\0')
  }
  return hash.digest('hex')
}

/**
 * Adds text of the harness to messages that were not sent yet. Text of the user gets its own row instead. Touches nothing but the end of the list: suffixes
 * a final tool result, else appends a marked user row, so a request ends with the user role.
 * A result that is too long with the text also gets a row, since the cut would drop part of the text.
 */
export function injectMidTurnHint(
  messages: Message[],
  text: string,
): Message[] {
  if (text.length === 0) return messages.slice()
  const last = messages[messages.length - 1]
  if (last?.role === 'tool' && last.blocks.some((block) => block.type === 'text')) {
    const added = text.startsWith('\n') ? text : `\n${text}`
    const body = last.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
    if (!isOverResultCap(body + added)) return suffixTextBlock(messages, messages.length - 1, added)
  }
  return [...messages, midTurnRow(text, 'hint')]
}

export function midTurnRow(text: string, kind: MidTurnKind): Extract<Message, { role: 'user' }> {
  return {
    id: crypto.randomUUID(),
    role: 'user',
    blocks: [{ type: 'text', text, midTurn: kind }],
    createdAt: Date.now(),
  }
}

function suffixTextBlock(messages: Message[], index: number, text: string): Message[] {
  const msg = messages[index]
  if (!msg) return messages.slice()
  const blocks = msg.blocks.slice()
  const textIdx = lastIndex(blocks, (b) => b.type === 'text')
  if (textIdx < 0) return messages.slice()
  const block = blocks[textIdx]
  if (!block || block.type !== 'text') return messages.slice()
  blocks[textIdx] = { type: 'text', text: block.text + text }
  const next = messages.slice()
  next[index] = { ...msg, blocks } as Message
  return next
}

function lastIndex<T>(items: readonly T[], pred: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item !== undefined && pred(item)) return i
  }
  return -1
}
