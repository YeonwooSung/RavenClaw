import { describe, expect, test } from 'bun:test'
import type { StreamEvent } from '@ravenclaw/core'
import { createLiveEventBatch } from './live-event-batch'
import { applyStreamEvent, type TranscriptRow } from './transcript'

describe('live event batches', () => {
  test('combines adjacent deltas and keeps tool and error order', () => {
    const batches: StreamEvent[][] = []
    const batch = createLiveEventBatch((events) => batches.push(events))
    const events: StreamEvent[] = [
      { type: 'text_delta', text: 'before ' },
      { type: 'text_delta', text: 'tool' },
      { type: 'tool_call', id: 'tool', name: 'Read', input: { path: 'example.txt' } },
      { type: 'tool_result', id: 'tool', result: { toolUseId: 'tool', ok: true, content: 'body' } },
      { type: 'thinking_delta', text: 'first ' },
      { type: 'thinking_delta', text: 'thought' },
      { type: 'text_delta', text: 'after ' },
      { type: 'text_delta', text: 'tool' },
      { type: 'error', message: 'stopped', recoverable: false },
      { type: 'text_delta', text: 'last' },
    ]
    for (const event of events) batch.push(event)
    batch.flush()
    const empty: TranscriptRow[] = []
    expect(batches.map((group) => group.map(({ type }) => type))).toEqual([
      ['text_delta', 'tool_call'],
      ['tool_result'],
      ['thinking_delta', 'text_delta', 'error'],
      ['text_delta'],
    ])
    expect(batches.flat().reduce(applyStreamEvent, empty)).toEqual(events.reduce(applyStreamEvent, empty))
    expect(events[0]).toEqual({ type: 'text_delta', text: 'before ' })
  })

  test('publishes incremental output without waiting for a tool or turn boundary', async () => {
    let publish!: (events: StreamEvent[]) => void
    const painted = new Promise<StreamEvent[]>((resolve) => { publish = resolve })
    const batch = createLiveEventBatch(publish)
    batch.push({ type: 'text_delta', text: 'streaming' })
    expect(await painted).toEqual([{ type: 'text_delta', text: 'streaming' }])
  })

  test('discards the scheduled tail when replacing the transcript', async () => {
    const published: StreamEvent[] = []
    const batch = createLiveEventBatch((events) => published.push(...events))
    batch.push({ type: 'text_delta', text: 'previous session' })
    batch.discard()
    batch.push({ type: 'text_delta', text: 'new session' })
    batch.flush()
    await Bun.sleep(45)
    expect(published).toEqual([{ type: 'text_delta', text: 'new session' }])
  })
})
