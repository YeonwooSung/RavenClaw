import { describe, expect, test } from 'bun:test'
import {
  beginQueueEdit,
  createMessageQueue,
  dequeue,
  enqueue,
  finishQueueEdit,
  formatQueue,
  move,
  parseQueueArg,
  peekAll,
  removeAt,
} from './message-queue'

describe('message queue', () => {
  test('enqueue returns length and dequeue is FIFO', () => {
    const q = createMessageQueue()
    expect(q.items).toEqual([])
    expect(enqueue(q, 'a')).toBe(1)
    expect(enqueue(q, 'b')).toBe(2)
    expect(dequeue(q)).toBe('a')
    expect(dequeue(q)).toBe('b')
    expect(dequeue(q)).toBeUndefined()
  })

  test('peekAll is a copy', () => {
    const q = createMessageQueue()
    enqueue(q, 'keep')
    const all = peekAll(q)
    all.push('mutated')
    expect(peekAll(q)).toEqual(['keep'])
  })

  test('removeAt and move', () => {
    const q = createMessageQueue()
    enqueue(q, 'a')
    enqueue(q, 'b')
    enqueue(q, 'c')
    expect(removeAt(q, 1)).toBe('b')
    expect(peekAll(q)).toEqual(['a', 'c'])
    expect(removeAt(q, 9)).toBeUndefined()
    enqueue(q, 'd')
    move(q, 2, 0)
    expect(peekAll(q)).toEqual(['d', 'a', 'c'])
    move(q, 0, 2)
    expect(peekAll(q)).toEqual(['a', 'c', 'd'])
    move(q, -1, 0)
    move(q, 0, 99)
    expect(peekAll(q)).toEqual(['a', 'c', 'd'])
  })

  test('formatQueue', () => {
    const q = createMessageQueue()
    expect(formatQueue(q)).toBe('queue empty')
    enqueue(q, 'first')
    enqueue(q, 'second')
    expect(formatQueue(q)).toBe('1. first\n2. second')
  })

  test('an edit holds only the selected message and preserves its position', () => {
    const q = createMessageQueue()
    enqueue(q, 'same')
    enqueue(q, 'same')
    enqueue(q, 'later')
    expect(beginQueueEdit(q, 1)).toBe('same')
    expect(dequeue(q)).toBe('same')
    expect(dequeue(q)).toBeUndefined()
    finishQueueEdit(q, 'revised')
    expect(peekAll(q)).toEqual(['revised', 'later'])
    expect(beginQueueEdit(q, 0)).toBe('revised')
    finishQueueEdit(q)
    expect(dequeue(q)).toBe('revised')
    expect(dequeue(q)).toBe('later')
  })
})

describe('parseQueueArg', () => {
  test('list, edit, drop, clear, and errors', () => {
    expect(parseQueueArg()).toEqual({ action: 'list' })
    expect(parseQueueArg('')).toEqual({ action: 'list' })
    expect(parseQueueArg('   ')).toEqual({ action: 'list' })
    expect(parseQueueArg('list')).toEqual({ action: 'list' })
    expect(parseQueueArg('drop 2')).toEqual({ action: 'drop', index: 2 })
    expect(parseQueueArg('DROP 2')).toEqual({ action: 'drop', index: 2 })
    expect(parseQueueArg('edit 2')).toEqual({ action: 'edit', index: 2 })
    expect(parseQueueArg('edit 2 first line\nsecond line')).toEqual({ action: 'edit', index: 2, text: 'first line\nsecond line' })
    expect(parseQueueArg('clear')).toEqual({ action: 'clear' })
    expect(parseQueueArg('drop')).toEqual({
      action: 'error',
      message: 'usage: /queue [edit <n> [text]|drop <n>|clear]',
    })
    expect(parseQueueArg('drop x')).toEqual({
      action: 'error',
      message: 'usage: /queue [edit <n> [text]|drop <n>|clear]',
    })
    expect(parseQueueArg('bogus')).toEqual({
      action: 'error',
      message: 'usage: /queue [edit <n> [text]|drop <n>|clear]',
    })
  })
})
