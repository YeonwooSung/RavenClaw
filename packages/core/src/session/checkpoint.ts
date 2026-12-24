import { isSummary } from '../loop/repair'
import type { JobCheckpoint, Message } from '../types'

/** A summary keeps the last checkpoint of the rows it stands for. */
function checkpointOf(msg: Message): JobCheckpoint | undefined {
  if (msg.role === 'assistant') return msg.checkpoint
  const first = isSummary(msg) ? msg.blocks[0] : undefined
  return first?.type === 'text' ? first.checkpoint : undefined
}

export function lastGitCheckpoint(messages: Message[]): JobCheckpoint | undefined {
  return messages.map(checkpointOf).findLast((checkpoint) => checkpoint?.commitSha)
}

export function lastTodoCheckpoint(messages: Message[]): JobCheckpoint | undefined {
  return messages.map(checkpointOf).findLast((checkpoint) => checkpoint !== undefined)
}

/** What a summary of these rows has to keep. A commit matters more than newer todos. */
export function lastCheckpoint(messages: Message[]): JobCheckpoint | undefined {
  return lastGitCheckpoint(messages) ?? lastTodoCheckpoint(messages)
}
