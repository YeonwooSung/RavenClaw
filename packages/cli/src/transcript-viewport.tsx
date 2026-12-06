import { Box, Text } from 'ink'
import { DEFAULT_SYNTAX_THEME, type SyntaxTheme } from '@ravenclaw/core'
import { displayText, wrapDisplayText } from './terminal-layout'
import { renderTerminalMarkdown, type StyledLine, type StyledRange, type TerminalStyle } from './terminal-markdown'
import { formatToolRow, renderStyledLine, visibleToolResult, type TranscriptRow } from './transcript'

export interface TranscriptPosition {
  row: number
  line: number
}

interface TranscriptMatch extends TranscriptPosition {
  start: number
  endLine: number
  end: number
}

type Line = StyledLine & TerminalStyle

type RowLines = (row: number) => readonly Line[]

const wrapped = new WeakMap<TranscriptRow, { columns: number; expanded: boolean; theme: SyntaxTheme; lines: Line[] }>()
const markdown = new WeakMap<TranscriptRow, { columns: number; theme: SyntaxTheme; lines: StyledLine[] }>()

function sourceLines(row: TranscriptRow, columns: number, expandedIds: ReadonlySet<string>, theme: SyntaxTheme): Line[] {
  let source: Line[]
  switch (row.kind) {
    case 'user':
      source = [{ text: '' }, { text: 'You', bold: true, color: 'cyan' }, { text: row.text }]
      break
    case 'assistant': {
      let cached = markdown.get(row)
      if (cached?.columns !== columns || cached.theme !== theme) {
        cached = { columns, theme, lines: renderTerminalMarkdown(row.text, columns, theme) }
        markdown.set(row, cached)
      }
      source = [{ text: '' }, ...cached.lines]
      break
    }
    case 'thinking':
      source = [{ text: row.text, dimColor: true }]
      break
    case 'tool': {
      const result = visibleToolResult(row, expandedIds)
      const mark = row.result ? (row.result.ok ? '✓' : '✗') : '…'
      const collapsed = result === undefined && Boolean(row.result?.ok && row.result.content)
      source = [{
        text: `${mark} ${formatToolRow(row.name, row.input)}${collapsed ? '  ·  Ctrl+O to expand' : ''}`,
        bold: true,
        color: row.result ? (row.result.ok ? 'green' : 'red') : 'cyan',
      }]
      const output = result ?? (!row.result && row.progress
        ? displayText(row.progress).trimEnd().split('\n').slice(-3).join('\n') : undefined)
      if (output) {
        for (const text of displayText(output).replace(/\n$/, '').split('\n')) {
          source.push({ text: `│ ${text}`, ...(row.result?.ok === false ? { color: 'red' } : { dimColor: true }) })
        }
      }
      break
    }
    case 'status':
      source = [{ text: row.message, dimColor: true }]
      break
    case 'compact':
      source = [{ text: `compact  ${row.summary}`, dimColor: true }]
      break
    case 'error':
      source = [{ text: row.message, color: 'red' }]
      break
  }

  return source
}

function linesForRow(row: TranscriptRow, columns: number, expandedIds: ReadonlySet<string>, theme: SyntaxTheme): Line[] {
  const expanded = row.kind === 'tool' && expandedIds.has(row.id)
  const cached = wrapped.get(row)
  if (cached?.columns === columns && cached.expanded === expanded && cached.theme === theme) return cached.lines
  const lines = sourceLines(row, columns, expandedIds, theme).flatMap(({ ranges = [], ...line }) => {
    let start = 0
    let nextRange = 0
    return wrapDisplayText(line.text, columns).map((text) => {
      const end = start + text.length
      const visible: StyledRange[] = []
      while (nextRange < ranges.length && ranges[nextRange]!.end <= start) nextRange++
      for (let i = nextRange; i < ranges.length && ranges[i]!.start < end; i++) {
        const range = ranges[i]!
        visible.push({ start: Math.max(0, range.start - start), end: Math.min(end, range.end) - start, style: range.style })
      }
      start = end
      return { ...line, text, ...(visible.length ? { ranges: visible } : {}) }
    })
  })
  wrapped.set(row, { columns, expanded, theme, lines })
  return lines
}

export function findTranscriptMatches(rows: readonly TranscriptRow[], columns: number, query: string, theme: SyntaxTheme = DEFAULT_SYNTAX_THEME): TranscriptMatch[] {
  if (!query) return []
  const pattern = new RegExp(query.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&'), 'giu')
  const matches: TranscriptMatch[] = []
  rows.forEach((row, index) => {
    const expanded = new Set(row.kind === 'tool' ? [row.id] : [])
    let line = 0
    for (const source of sourceLines(row, columns, expanded, theme)) {
      for (const logical of displayText(source.text).split('\n')) {
        const parts = wrapDisplayText(logical, columns)
        const offsets = [0]
        for (const part of parts) offsets.push(offsets[offsets.length - 1]! + part.length)
        let first = 0
        let last = 0
        for (const hit of logical.matchAll(pattern)) {
          const start = hit.index
          const end = start + hit[0].length
          while (offsets[first + 1]! <= start) first++
          last = Math.max(first, last)
          while (offsets[last + 1]! < end) last++
          matches.push({ row: index, line: line + first, start: start - offsets[first]!,
            endLine: line + last, end: end - offsets[last]! })
        }
        line += parts.length
      }
    }
  })
  return matches
}

function earlier(a: TranscriptPosition, b: TranscriptPosition): boolean {
  return a.row < b.row || (a.row === b.row && a.line < b.line)
}

function retreat(source: RowLines, position: TranscriptPosition, lines: number): TranscriptPosition {
  let { row, line } = position
  while (lines > line && row > 0) {
    lines -= line + 1
    row--
    line = source(row).length - 1
  }
  return { row, line: Math.max(0, line - lines) }
}

export function transcriptPage(opts: {
  rows: readonly TranscriptRow[]
  columns: number
  height: number
  anchor: TranscriptPosition | undefined
  expandedIds: ReadonlySet<string>
  syntaxTheme?: SyntaxTheme
}) {
  const source = (row: number) => {
    const item = opts.rows[row]
    return item ? linesForRow(item, opts.columns, opts.expandedIds, opts.syntaxTheme ?? DEFAULT_SYNTAX_THEME) : []
  }
  const tail = retreat(source, { row: opts.rows.length, line: 0 }, opts.height)
  const anchor = opts.anchor
    ? { row: opts.anchor.row, line: Math.min(opts.anchor.line, Math.max(0, source(opts.anchor.row).length - 1)) }
    : tail
  const top = earlier(anchor, tail) ? anchor : tail
  const lines: Array<{ row: number; line: number; view: Line }> = []
  let { row, line } = top
  while (row < opts.rows.length && lines.length < opts.height) {
    const view = source(row)[line]
    if (view) lines.push({ row, line, view })
    line++
    if (line >= source(row).length) {
      row++
      line = 0
    }
  }
  const hasEarlier = top.row > 0 || top.line > 0
  const hasLater = row < opts.rows.length
  const last = lines.at(-1)
  const next = opts.height > 1 && last ? { row: last.row, line: last.line } : { row, line }
  return {
    lines,
    top,
    hasEarlier,
    hasLater,
    previous: retreat(source, top, Math.max(1, opts.height - 1)),
    next: hasLater && earlier(next, tail) ? next : undefined,
    scroll(distance: number): TranscriptPosition | undefined {
      if (distance < 0) return hasEarlier ? retreat(source, top, -distance) : opts.anchor
      let { row, line } = top
      line += distance
      while (row < tail.row && line >= source(row).length) {
        line -= source(row).length
        row++
      }
      const position = { row, line }
      return earlier(position, tail) ? position : undefined
    },
  }
}

export function TranscriptViewport(props: {
  page: ReturnType<typeof transcriptPage>
  selectedIndex: number | undefined
  match?: TranscriptMatch | undefined
}) {
  return (
    <Box flexDirection="column">
      {props.page.lines.map(({ row, line, view }) => {
        const { text, ranges, ...style } = view
        const { match } = props
        const highlight = match && row === match.row && line >= match.line && line <= match.endLine
        const start = match?.line === line ? match.start : 0
        const end = match?.endLine === line ? match.end : text.length
        return (
          <Text key={`${row}:${line}`} {...style} inverse={!match && row === props.selectedIndex} wrap="truncate-end">
            {renderStyledLine({ text: text || ' ', ...(ranges ? { ranges } : {}) }, highlight ? { start, end } : undefined)}
          </Text>
        )
      })}
    </Box>
  )
}
