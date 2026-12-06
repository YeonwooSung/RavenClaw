type QueuedMessage = { text: string }

export type MessageQueue = { items: QueuedMessage[]; editing?: QueuedMessage }

export type QueueArg =
  | { action: 'list' }
  | { action: 'drop'; index: number }
  | { action: 'edit'; index: number; text?: string }
  | { action: 'clear' }
  | { action: 'error'; message: string }

const USAGE = 'usage: /queue [edit <n> [text]|drop <n>|clear]'

export function createMessageQueue(): MessageQueue {
  return { items: [] }
}

export function enqueue(q: MessageQueue, text: string): number {
  q.items.push({ text })
  return q.items.length
}

export function dequeue(q: MessageQueue): string | undefined {
  // Keep the original in its queue position, but hold it until editing ends.
  if (q.editing && q.items[0] === q.editing) return undefined
  return q.items.shift()?.text
}

export function peekAll(q: MessageQueue): string[] {
  return q.items.map(({ text }) => text)
}

export function clearQueue(q: MessageQueue): void {
  q.items.length = 0
  delete q.editing
}

export function beginQueueEdit(q: MessageQueue, index: number): string | undefined {
  const item = q.items[index]
  if (!item || q.editing) return undefined
  q.editing = item
  return item.text
}

export function finishQueueEdit(q: MessageQueue, text?: string): void {
  if (q.editing && text !== undefined) q.editing.text = text
  delete q.editing
}

export function removeAt(q: MessageQueue, index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index >= q.items.length) return undefined
  const [removed] = q.items.splice(index, 1)
  if (removed === q.editing) delete q.editing
  return removed?.text
}

export function move(q: MessageQueue, from: number, to: number): void {
  if (!Number.isInteger(from) || !Number.isInteger(to)) return
  if (from < 0 || from >= q.items.length) return
  if (to < 0 || to >= q.items.length) return
  if (from === to) return
  const [item] = q.items.splice(from, 1)
  if (item === undefined) return
  q.items.splice(to, 0, item)
}

export function formatQueue(q: MessageQueue): string {
  if (q.items.length === 0) return 'queue empty'
  return q.items.map(({ text }, i) => `${i + 1}. ${text}`).join('\n')
}

export function parseQueueArg(arg?: string): QueueArg {
  if (arg === undefined || arg.trim() === '') return { action: 'list' }
  const trimmed = arg.trim()
  const verb = trimmed.split(/\s+/, 1)[0]?.toLowerCase()
  const rest = trimmed.slice(verb?.length ?? 0).trim()
  if (verb === 'list') {
    if (rest !== '') return { action: 'error', message: USAGE }
    return { action: 'list' }
  }
  if (verb === 'clear') {
    if (rest !== '') return { action: 'error', message: USAGE }
    return { action: 'clear' }
  }
  if (verb === 'drop') {
    if (!/^\d+$/.test(rest)) return { action: 'error', message: USAGE }
    return { action: 'drop', index: Number(rest) }
  }
  if (verb === 'edit') {
    const match = /^(\d+)(?:\s+([\s\S]+))?$/.exec(rest)
    if (!match) return { action: 'error', message: USAGE }
    const index = Number(match[1])
    return match[2] === undefined ? { action: 'edit', index } : { action: 'edit', index, text: match[2] }
  }
  return { action: 'error', message: USAGE }
}
