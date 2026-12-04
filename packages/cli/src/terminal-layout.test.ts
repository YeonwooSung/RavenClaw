import { describe, expect, test } from 'bun:test'
import { panelPage } from './session-panel'
import { composerWindow, wrapDisplayText } from './terminal-layout'
import { transcriptPage } from './transcript-viewport'
import type { TranscriptRow } from './transcript'

describe('terminal layout', () => {
  test('wraps wide graphemes and removes control sequences from displayed text', () => {
    expect(wrapDisplayText('\x1b[31m가👩‍💻나\x1b[0m\r\nx', 4)).toEqual(['가👩‍💻', '나', 'x'])
  })

  test('keeps the caret inside a long draft viewport, including after a full line', () => {
    expect(composerWindow('first\nhell', 10, 4, 2)).toEqual([
      { text: 'hell' },
      { text: ' ', cursor: 0 },
    ])
    expect(composerWindow('가나\nnext\nlast', 1, 4, 1)).toEqual([{ text: '가나', cursor: 1 }])
  })

  test('pages inside a long transcript row and keeps the top anchor as new lines arrive', () => {
    const rows: TranscriptRow[] = [{ kind: 'assistant', text: '1\n2\n3\n4\n5\n6' }]
    const opts = { rows, columns: 20, height: 3, anchor: undefined, expandedIds: new Set<string>() }
    const tail = transcriptPage(opts)
    expect(tail.lines.map(({ view }) => view.text)).toEqual(['4', '5', '6'])
    const earlier = transcriptPage({ ...opts, anchor: tail.previous })
    expect(earlier.lines.map(({ view }) => view.text)).toEqual(['2', '3', '4'])
    const streamed = transcriptPage({
      ...opts,
      anchor: earlier.top,
      rows: [{ kind: 'assistant', text: '1\n2\n3\n4\n5\n6\n7' }],
    })
    expect(streamed.lines).toEqual(earlier.lines)
    expect(transcriptPage({ ...opts, anchor: earlier.next }).lines).toEqual(tail.lines)
  })

  test('can move forward inside a one-line viewport', () => {
    const rows: TranscriptRow[] = [{ kind: 'status', message: 'one\ntwo\nthree' }]
    const opts = { rows, columns: 20, height: 1, expandedIds: new Set<string>() }
    const page = transcriptPage({ ...opts, anchor: { row: 0, line: 0 } })
    expect(page.next).toEqual({ row: 0, line: 1 })
  })

  test('keeps dialog selections visible and clamps a paged notice after resize', () => {
    const panel = { key: 'test', title: 'Output', lines: ['1', '2', '3', '4', '5'] }
    expect(panelPage({ ...panel, selected: 4 }, 3, 0).lines).toEqual(['4', '5'])
    expect(panelPage(panel, 5, 8).lines).toEqual(['2', '3', '4', '5'])
  })
})
