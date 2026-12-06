import type { StreamEvent } from '@ravenclaw/core'

const DELTA_FRAME_MS = 32

type Delta = Extract<StreamEvent, { type: 'text_delta' | 'thinking_delta' | 'tool_progress' }>

export function createLiveEventBatch(publish: (events: StreamEvent[]) => void) {
  let pending: Delta[] = []
  let timer: ReturnType<typeof setTimeout> | undefined

  function take(): StreamEvent[] {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    const events = pending
    pending = []
    return events
  }

  function flush() {
    const events = take()
    if (events.length > 0) publish(events)
  }

  return {
    push(event: StreamEvent) {
      if (event.type !== 'text_delta' && event.type !== 'thinking_delta' && event.type !== 'tool_progress') {
        publish([...take(), event])
        return
      }
      const last = pending.at(-1)
      if (last?.type === event.type && (event.type !== 'tool_progress' || (last.type === 'tool_progress' && last.id === event.id))) {
        last.text += event.text
      }
      else pending.push({ ...event })
      timer ??= setTimeout(flush, DELTA_FRAME_MS)
    },
    flush,
    discard() { take() },
  }
}
