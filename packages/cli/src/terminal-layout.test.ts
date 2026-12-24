import { describe, expect, test } from 'bun:test'
import { panelPage } from './session-panel'
import { composerWindow, wrapDisplayText } from './terminal-layout'
import { renderTerminalMarkdown, supportsTerminalMarkdown } from './terminal-markdown'
import { findTranscriptMatches, transcriptPage } from './transcript-viewport'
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

  test.skipIf(!supportsTerminalMarkdown)('renders Markdown blocks and keeps unfinished code readable', () => {
    const markdown = [
      '## Summary', '', '**Bold and *italic*** with `code`.', '',
      '- [x] built', '  - nested', '', '> quoted', '',
      '| Name | Status |', '| --- | --- |', '| 漢 | Ready |', '',
      '[Docs](https://example.test/docs)', '', '```ts', '  const value = 1',
    ].join('\n')
    const lines = renderTerminalMarkdown(markdown, 60)
    expect(lines[0]).toEqual({ text: 'Summary', ranges: [{ start: 0, end: 7, style: { color: 'cyan', bold: true } }] })
    const emphasis = lines.find((line) => line.text.includes('Bold and'))
    expect(emphasis?.text).toBe('Bold and italic with code.')
    expect(emphasis?.ranges).toContainEqual({ start: 9, end: 15, style: { bold: true, italic: true } })
    const text = lines.map((line) => line.text).join('\n')
    expect(text).toContain('☑ built\n  • nested')
    expect(text).toContain('│ quoted')
    expect(text).toContain('Name │ Status\n漢   │ Ready')
    expect(text).toContain('Docs (https://example.test/docs)')
    expect(text).toContain('╭─ ts\n│   const value = 1\n╰─')
    expect(text).not.toMatch(/[\x01-\x03]/)
  })

  test.skipIf(!supportsTerminalMarkdown)('renders a code block that names no language', () => {
    for (const markdown of ['```\nplain\n```', 'intro\n\n    plain']) {
      const text = renderTerminalMarkdown(markdown, 60).map((line) => line.text).join('\n')
      expect(text).toContain('╭─ code\n│ plain\n╰─')
    }
  })

  test.skipIf(!supportsTerminalMarkdown)('wraps styles and searches the same displayed Markdown text', () => {
    const rows: TranscriptRow[] = [{ kind: 'assistant', text: '**abcdef**' }]
    const { lines } = transcriptPage({ rows, columns: 4, height: 3, anchor: undefined, expandedIds: new Set() })
    expect(lines.map(({ view }) => view)).toEqual([
      { text: '' },
      { text: 'abcd', ranges: [{ start: 0, end: 4, style: { bold: true } }] },
      { text: 'ef', ranges: [{ start: 0, end: 2, style: { bold: true } }] },
    ])
    expect(findTranscriptMatches(rows, 4, 'cde')).toEqual([
      { row: 0, line: 1, start: 2, endLine: 2, end: 1 },
    ])
  })

  test('recolors cached code without changing the transcript text, wrapping, or search offsets', () => {
    const rows: TranscriptRow[] = [{ kind: 'assistant', text: '```ts\nconst value = "한글";\n```\n\n```unknown\nconst untouched = 1\n```' }]
    const opts = { rows, columns: 18, height: 12, anchor: { row: 0, line: 0 }, expandedIds: new Set<string>() }
    const dark = transcriptPage({ ...opts, syntaxTheme: 'dark' }).lines.map(({ view }) => view)
    const light = transcriptPage({ ...opts, syntaxTheme: 'light' }).lines.map(({ view }) => view)
    const off = transcriptPage({ ...opts, syntaxTheme: 'off' }).lines.map(({ view }) => view)
    expect(dark.map(({ text }) => text)).toEqual(off.map(({ text }) => text))
    expect(light.map(({ text }) => text)).toEqual(off.map(({ text }) => text))
    expect(dark.find(({ text }) => text.includes('const value'))?.ranges?.map(({ style }) => style.color))
      .toContain('magentaBright')
    expect(light.find(({ text }) => text.includes('const value'))?.ranges?.map(({ style }) => style.color))
      .toContain('magenta')
    expect(off.find(({ text }) => text.includes('const value'))?.ranges?.map(({ style }) => style.color) ?? [])
      .not.toContain('magenta')
    expect(dark.find(({ text }) => text.includes('const untouched'))?.ranges?.map(({ style }) => style.color) ?? [])
      .not.toContain('magentaBright')
    const matches = findTranscriptMatches(rows, 18, 'value', 'light')
    expect(matches).toHaveLength(1)
    expect(matches).toEqual(findTranscriptMatches(rows, 18, 'value', 'off'))
  })
})
