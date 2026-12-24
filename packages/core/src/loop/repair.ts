import type { ContentBlock, JobCheckpoint, Message, MidTurnKind, UserOrToolBlock } from '../types'
import { INCOMPLETE_TEXT, isIncompleteResult, makeToolMessage } from './pairing'

export const ASSISTANT_STUB_TEXT = '(continuing from the summary above)'
/** Earlier versions stored this row in front of the summary. */
const LEADING_STUB_TEXT = '(conversation summary follows)'

/** Set on a user row added while a turn ran. */
export function midTurnKind(msg: Message): MidTurnKind | undefined {
  const first = msg.role === 'user' ? msg.blocks[0] : undefined
  return first?.type === 'text' ? first.midTurn : undefined
}

/** True for a prompt, false for a hint or steering added during a turn, and for a compaction summary. */
export function startsUserTurn(msg: Message): msg is Extract<Message, { role: 'user' }> {
  return msg.role === 'user' && midTurnKind(msg) === undefined && !isSummary(msg)
}

/** True for the row a compaction puts in place of older ones. */
export function isSummary(msg: Message): msg is Extract<Message, { role: 'user' }> {
  const first = msg.role === 'user' ? msg.blocks[0] : undefined
  return first?.type === 'text' && first.summary === true
}

/**
 * Marks a summary that an earlier version stored without a mark. It is the first user row of
 * its path and its text is that of a recorded boundary. Without a stub in front of it, it was also
 * written after the row that follows it.
 */
export function markStoredSummary(path: Message[], boundaries: () => string[]): Message[] {
  const at = isLeadingStub(path[0]) ? 1 : 0
  const row = path[at]
  const [block, ...more] = row && startsUserTurn(row) ? row.blocks : []
  if (row?.role !== 'user' || block?.type !== 'text' || more.length > 0) return path
  // A prompt can have the same text, but it is older than its answer.
  const next = path[at + 1]
  if (at === 0 && next && !isAssistantStub(next) && row.createdAt < next.createdAt) return path
  const recorded = boundaries()
  const summaries = recorded.slice(recorded.lastIndexOf('clear') + 1).filter((text) => text !== 'rewind')
  if (!summaries.includes(block.text)) return path
  return path.with(at, { ...row, blocks: [{ ...block, summary: true }] })
}

/** True for the row a compaction adds with todos, plan, files and skills. */
export function isRestoredNotes(msg: Message): boolean {
  const first = msg.role === 'user' ? msg.blocks[0] : undefined
  return first?.type === 'text' && first.restored === true
}

function textOf(msg: Message): string {
  return msg.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('')
}

function hasToolUse(msg: Message): boolean {
  return msg.role === 'assistant' && msg.blocks.some((block) => block.type === 'tool_use')
}

/** Adds the blocks of a second user message. The first ones stay as they are, since they may have been sent already. */
export function joinUserBlocks<T extends UserOrToolBlock>(a: T[], b: T[]): T[] {
  const [first, ...rest] = b
  return [...a, ...(first?.type === 'text' ? [{ ...first, text: `\n\n${first.text}` }, ...rest] : b)]
}

function joinUsers(
  a: Extract<Message, { role: 'user' }>,
  b: Extract<Message, { role: 'user' }>,
): Extract<Message, { role: 'user' }> {
  return {
    id: a.id,
    role: 'user',
    blocks: joinUserBlocks(a.blocks, b.blocks),
    createdAt: a.createdAt,
  }
}

function joinAssistants(
  a: Extract<Message, { role: 'assistant' }>,
  b: Extract<Message, { role: 'assistant' }>,
): Extract<Message, { role: 'assistant' }> {
  const bText = textOf(b)
  const bHasThinking = b.blocks.some((block) => block.type === 'thinking')
  const bHasTools = b.blocks.some((block) => block.type === 'tool_use')
  if (!bText && !bHasThinking && !bHasTools) return a

  const thinking = a.blocks.filter(
    (block): block is Extract<ContentBlock, { type: 'thinking' }> =>
      block.type === 'thinking',
  )
  const text = [textOf(a), bText].filter((part) => part.length > 0).join('\n\n')
  const blocks: ContentBlock[] = [...thinking]
  if (text) blocks.push({ type: 'text', text })
  const out: Extract<Message, { role: 'assistant' }> = {
    id: a.id,
    role: 'assistant',
    blocks,
    createdAt: a.createdAt,
  }
  if (a.usage) out.usage = a.usage
  const checkpoint = b.checkpoint ?? a.checkpoint
  if (checkpoint) out.checkpoint = checkpoint
  return out
}

function flushUnpaired(out: Message[], openCallIds?: Set<string>): void {
  let i = out.length - 1
  while (i >= 0 && out[i]?.role === 'tool') i -= 1
  const asst = i >= 0 ? out[i] : undefined
  if (!asst || asst.role !== 'assistant') return
  const existing = new Set<string>()
  for (let j = i + 1; j < out.length; j++) {
    const msg = out[j]
    if (msg?.role === 'tool') existing.add(msg.toolUseId)
  }
  for (const block of asst.blocks) {
    if (block.type === 'tool_use' && !existing.has(block.id)) {
      if (openCallIds?.has(block.id)) continue
      out.push(makeToolMessage(block.id, false, INCOMPLETE_TEXT))
    }
  }
}

/** True for the row between a summary and a tail that starts with a prompt. */
export function isAssistantStub(msg: Message): boolean {
  return msg.role === 'assistant' && !hasToolUse(msg) && textOf(msg) === ASSISTANT_STUB_TEXT
}

function isLeadingStub(msg: Message | undefined): boolean {
  return msg?.role === 'assistant' && !hasToolUse(msg) && textOf(msg) === LEADING_STUB_TEXT
}

function cannotStart(msg: Message | undefined): boolean {
  return msg?.role === 'tool' || isLeadingStub(msg)
}

export function repairRoleAlternation(messages: Message[], openCallIds?: Set<string>): Message[] {
  let start = 0
  while (start < messages.length && cannotStart(messages[start])) start += 1
  const out: Message[] = []

  for (let idx = start; idx < messages.length; idx++) {
    const msg = messages[idx]
    if (!msg) continue

    if (msg.role === 'tool') {
      let i = out.length - 1
      while (i >= 0 && out[i]?.role === 'tool') i -= 1
      const asst = i >= 0 ? out[i] : undefined
      if (!asst || asst.role !== 'assistant') continue
      const uses = new Set(
        asst.blocks
          .filter(
            (block): block is Extract<ContentBlock, { type: 'tool_use' }> =>
              block.type === 'tool_use',
          )
          .map((block) => block.id),
      )
      if (!uses.has(msg.toolUseId)) continue
      const already = out.findIndex(
        (row, at) => at > i && row.role === 'tool' && row.toolUseId === msg.toolUseId,
      )
      const placeholder = out[already]
      if (!placeholder) out.push(msg)
      else if (isIncompleteResult(placeholder)) out[already] = msg
      continue
    }

    if (msg.role === 'user') {
      flushUnpaired(out, openCallIds)
      const last = out[out.length - 1]
      if (last && startsUserTurn(last) && startsUserTurn(msg)) {
        out[out.length - 1] = joinUsers(last, msg)
      } else {
        out.push(msg)
      }
      continue
    }

    flushUnpaired(out, openCallIds)
    const last = out[out.length - 1]
    if (last?.role === 'assistant' && !hasToolUse(last) && !hasToolUse(msg)) {
      out[out.length - 1] = joinAssistants(last, msg)
    } else {
      out.push(msg)
    }
  }

  flushUnpaired(out, openCallIds)
  return out
}

/**
 * The results `repaired` added after the last stored message, which is where a store
 * appends. A gap further back stays repaired in memory only.
 */
export function addedTailResults(
  stored: Message[],
  repaired: Message[],
): Array<Extract<Message, { role: 'tool' }>> {
  const known = new Set(stored.map((msg) => msg.id))
  const last = repaired.findLastIndex((msg) => msg.role !== 'tool')
  return repaired
    .slice(last + 1)
    .filter((msg): msg is Extract<Message, { role: 'tool' }> => msg.role === 'tool' && !known.has(msg.id))
}

function ownerIndex(messages: Message[], toolUseId: string): number {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || msg.role !== 'assistant') continue
    if (msg.blocks.some((block) => block.type === 'tool_use' && block.id === toolUseId)) {
      return i
    }
  }
  return -1
}

export function selectProtectedTail(messages: Message[], n: number): Message[] {
  if (n <= 0 || messages.length === 0) return []
  let start = Math.max(0, messages.length - n)

  let changed = true
  while (changed && start > 0) {
    changed = false
    const first = messages[start]
    if (first?.role === 'tool') {
      const owner = ownerIndex(messages, first.toolUseId)
      if (owner >= 0 && owner < start) {
        start = owner
      } else {
        start -= 1
      }
      changed = true
      continue
    }
    for (let i = start; i < messages.length; i++) {
      const msg = messages[i]
      if (msg?.role !== 'tool') continue
      const owner = ownerIndex(messages, msg.toolUseId)
      if (owner >= 0 && owner < start) {
        start = owner
        changed = true
      }
    }
  }

  return messages.slice(start)
}

export function buildPostCompactMessages(
  summary: string,
  tail: Message[],
  kept: { checkpoint?: JobCheckpoint | undefined; prompt?: UserOrToolBlock | undefined } = {},
): Message[] {
  const now = Date.now()
  // Newer than the tail, since that is how a later turn sees that usage in the tail is from before the compaction.
  const createdAt = tail.some((msg) => msg.createdAt === now) ? now + 1 : now
  const userSummary: Extract<Message, { role: 'user' }> = {
    id: crypto.randomUUID(),
    role: 'user',
    blocks: [
      { type: 'text', text: summary, summary: true, ...(kept.checkpoint ? { checkpoint: kept.checkpoint } : {}) },
      ...(kept.prompt ? [kept.prompt] : []),
    ],
    createdAt,
  }
  if (tail.length === 0) return [userSummary]
  if (tail[0]?.role === 'user') {
    const stub: Extract<Message, { role: 'assistant' }> = {
      id: crypto.randomUUID(),
      role: 'assistant',
      blocks: [{ type: 'text', text: ASSISTANT_STUB_TEXT }],
      createdAt,
    }
    return [userSummary, stub, ...tail]
  }
  return [userSummary, ...tail]
}
