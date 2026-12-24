import { createHash } from 'node:crypto'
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
 * Adds text to messages that were not sent yet. Touches nothing but the end of the list: suffixes
 * a final tool result, else appends a marked user row, so a request ends with the user role.
 */
export function injectMidTurnHint(
  messages: Message[],
  text: string,
  kind: MidTurnKind = 'hint',
): Message[] {
  if (text.length === 0) return messages.slice()
  const last = messages[messages.length - 1]
  if (last?.role === 'tool' && last.blocks.some((block) => block.type === 'text')) {
    return suffixTextBlock(messages, messages.length - 1, text.startsWith('\n') ? text : `\n${text}`)
  }
  return [...messages, midTurnRow(text, kind)]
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
