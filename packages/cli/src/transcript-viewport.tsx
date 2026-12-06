import { Box, Text } from 'ink'
import { displayText, wrapDisplayText } from './terminal-layout'
import { formatToolRow, visibleToolResult, type TranscriptRow } from './transcript'

export interface TranscriptPosition {
  row: number
  line: number
}

interface TranscriptMatch extends TranscriptPosition {
  start: number
  endLine: number
  end: number
}

type Line = {
  text: string
  color?: 'cyan' | 'green' | 'red'
  bold?: boolean
  dimColor?: boolean
}

type RowLines = (row: number) => readonly Line[]

const wrapped = new WeakMap<TranscriptRow, { columns: number; expanded: boolean; lines: Line[] }>()

function sourceLines(row: TranscriptRow, expandedIds: ReadonlySet<string>): Line[] {
  let source: Line[]
  switch (row.kind) {
    case 'user':
      source = [{ text: '' }, { text: 'You', bold: true, color: 'cyan' }, { text: row.text }]
      break
    case 'assistant':
      source = [{ text: '' }, { text: row.text }]
      break
    case 'thinking':
      source = [{ text: row.text, dimColor: true }]
      break
    case 'tool': {
      const result = visibleToolResult(row, expandedIds)
      const mark = row.result ? (row.result.ok ? '✓' : '✗') : '…'
      const collapsed = result === undefined && Boolean(row.result?.ok && row.result.content)
      source = [{
        text: `${mark} ${formatToolRow(row.name, row.input)}${collapsed ? '  …' : ''}`,
        color: row.result ? (row.result.ok ? 'green' : 'red') : 'cyan',
      }]
      if (result !== undefined) source.push(row.result?.ok
        ? { text: result, dimColor: true }
        : { text: result, color: 'red' })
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

function linesForRow(row: TranscriptRow, columns: number, expandedIds: ReadonlySet<string>): Line[] {
  const expanded = row.kind === 'tool' && expandedIds.has(row.id)
  const cached = wrapped.get(row)
  if (cached?.columns === columns && cached.expanded === expanded) return cached.lines
  const lines = sourceLines(row, expandedIds).flatMap((line) =>
    wrapDisplayText(line.text, columns).map((text) => ({ ...line, text })),
  )
  wrapped.set(row, { columns, expanded, lines })
  return lines
}

export function findTranscriptMatches(rows: readonly TranscriptRow[], columns: number, query: string): TranscriptMatch[] {
  if (!query) return []
  const pattern = new RegExp(query.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&'), 'giu')
  const matches: TranscriptMatch[] = []
  rows.forEach((row, index) => {
    const expanded = new Set(row.kind === 'tool' ? [row.id] : [])
    let line = 0
    for (const source of sourceLines(row, expanded)) {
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
}) {
  const source = (row: number) => {
    const item = opts.rows[row]
    return item ? linesForRow(item, opts.columns, opts.expandedIds) : []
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
        const { text, ...style } = view
        const { match } = props
        const highlight = match && row === match.row && line >= match.line && line <= match.endLine
        const start = match?.line === line ? match.start : 0
        const end = match?.endLine === line ? match.end : text.length
        return (
          <Text key={`${row}:${line}`} {...style} inverse={!match && row === props.selectedIndex} wrap="truncate-end">
            {highlight ? <>{text.slice(0, start)}<Text inverse>{text.slice(start, end)}</Text>{text.slice(end)}</> : text || ' '}
          </Text>
        )
      })}
    </Box>
  )
}
