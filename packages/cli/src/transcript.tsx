import { Box, Text } from 'ink'
import { DEFAULT_SYNTAX_THEME, type Message, type StreamEvent, type SyntaxTheme, type ToolResult } from '@ravenclaw/core'
import { renderPlainTerminalMarkdown, type StyledLine } from './terminal-markdown'

export type TranscriptRow =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; id: string; name: string; input: unknown; result?: ToolResult; progress?: string }
  | { kind: 'status'; message: string }
  | { kind: 'compact'; summary: string }
  | { kind: 'error'; message: string }

export type TranscriptProps = {
  rows: TranscriptRow[]
  selectedIndex?: number
  expandedIds?: ReadonlySet<string>
  onToggleExpand?: (id: string) => void
  syntaxTheme?: SyntaxTheme
}

const COMPACT_TOOLS = new Set(['Read', 'Grep', 'Glob'])

export const RESULT_CLIP = 2000
export const TRANSCRIPT_WINDOW = 200
export const TRANSCRIPT_EXPAND_KEY = 'ctrl+o'

export function windowedRows(
  rows: readonly TranscriptRow[],
  selectedIndex?: number,
  window = TRANSCRIPT_WINDOW,
): { rows: TranscriptRow[]; offset: number } {
  if (rows.length <= window) return { rows: [...rows], offset: 0 }
  let start = rows.length - window
  if (selectedIndex !== undefined && selectedIndex < start) {
    start = Math.max(0, selectedIndex)
  }
  return { rows: rows.slice(start, start + window), offset: start }
}

export function isCompactTool(name: string): boolean {
  return COMPACT_TOOLS.has(name)
}

export function clipToolResult(text: string): string {
  return clip(text, RESULT_CLIP)
}

export function toggleExpanded(ids: Set<string>, id: string): Set<string> {
  const next = new Set(ids)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

export function selectedToolId(
  rows: readonly TranscriptRow[],
  selectedIndex: number | undefined,
): string | undefined {
  if (selectedIndex === undefined || selectedIndex < 0) return undefined
  const row = rows[selectedIndex]
  return row?.kind === 'tool' ? row.id : undefined
}

export function shouldToggleExpand(
  input: string,
  key: { ctrl?: boolean },
): boolean {
  return key.ctrl === true && (input === 'o' || input === 'O')
}

export function visibleToolResult(
  row: Extract<TranscriptRow, { kind: 'tool' }>,
  expandedIds?: ReadonlySet<string>,
): string | undefined {
  const content = row.result?.content
  if (!content) return undefined
  if (row.result?.ok && isCompactTool(row.name) && expandedIds?.has(row.id) !== true) return undefined
  return clipToolResult(content)
}

export function formatToolRow(name: string, input: unknown): string {
  const label = toolArg(name, input)
  return label ? `${name} ${label}` : name
}

function toolArg(name: string, input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const rec = input as Record<string, unknown>
  if (name === 'Read' || name === 'Edit' || name === 'Write') {
    return typeof rec.path === 'string' ? rec.path : undefined
  }
  if (name === 'Grep' || name === 'Glob') {
    return typeof rec.pattern === 'string' ? rec.pattern : undefined
  }
  if (name === 'Bash') {
    return typeof rec.command === 'string' ? clip(rec.command, 60) : undefined
  }
  if (name === 'Skill') {
    return typeof rec.name === 'string' ? rec.name : undefined
  }
  return undefined
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export function applyStreamEvent(rows: TranscriptRow[], event: StreamEvent): TranscriptRow[] {
  switch (event.type) {
    case 'text_delta': {
      const last = rows[rows.length - 1]
      if (last?.kind === 'assistant') {
        return [...rows.slice(0, -1), { kind: 'assistant', text: last.text + event.text }]
      }
      return [...rows, { kind: 'assistant', text: event.text }]
    }
    case 'thinking_delta': {
      const last = rows[rows.length - 1]
      if (last?.kind === 'thinking') {
        return [...rows.slice(0, -1), { kind: 'thinking', text: last.text + event.text }]
      }
      return [...rows, { kind: 'thinking', text: event.text }]
    }
    case 'tool_call':
      return [
        ...rows,
        { kind: 'tool', id: event.id, name: event.name, input: event.input },
      ]
    case 'tool_progress': {
      const index = rows.findLastIndex((row) => row.kind === 'tool' && row.id === event.id)
      const row = rows[index]
      if (row?.kind !== 'tool' || row.name !== 'Bash' || row.result) return rows
      return rows.with(index, { ...row, progress: ((row.progress ?? '') + event.text).slice(-24_000) })
    }
    case 'tool_result':
      return rows.map((row) =>
        row.kind === 'tool' && row.id === event.id
          ? { kind: 'tool', id: row.id, name: row.name, input: row.input, result: event.result }
          : row,
      )
    case 'status':
      return [...rows, { kind: 'status', message: event.message }]
    case 'compact':
      return [...rows, { kind: 'compact', summary: event.summary }]
    case 'error':
      return [...rows, { kind: 'error', message: event.message }]
    default:
      return rows
  }
}

export function rowsFromMessages(messages: Message[]): TranscriptRow[] {
  const rows: TranscriptRow[] = []
  for (const msg of messages) {
    if (msg.role === 'user') {
      const text = msg.blocks
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('')
      if (text) rows.push({ kind: 'user', text })
      continue
    }
    if (msg.role === 'assistant') {
      for (const block of msg.blocks) {
        if (block.type === 'text' && block.text) {
          rows.push({ kind: 'assistant', text: block.text })
        } else if (block.type === 'thinking' && block.text) {
          rows.push({ kind: 'thinking', text: block.text })
        } else if (block.type === 'tool_use') {
          rows.push({
            kind: 'tool',
            id: block.id,
            name: block.name,
            input: block.input,
          })
        }
      }
      continue
    }
    const idx = rows.findIndex((row) => row.kind === 'tool' && row.id === msg.toolUseId)
    if (idx >= 0) {
      const row = rows[idx]
      if (row?.kind === 'tool') {
        const next: TranscriptRow = {
          ...row,
          result: {
            toolUseId: msg.toolUseId,
            ok: msg.ok,
            content:
              msg.blocks.find((block): block is { type: 'text'; text: string } => block.type === 'text')
                ?.text ?? '',
          },
        }
        rows[idx] = next
      }
    }
  }
  return rows
}

export function Transcript(props: TranscriptProps) {
  const windowed = windowedRows(props.rows, props.selectedIndex)
  return (
    <Box flexDirection="column">
      {windowed.rows.map((row, i) => (
        <TranscriptItem
          key={rowKey(row, windowed.offset + i)}
          row={row}
          selected={props.selectedIndex === windowed.offset + i}
          expandedIds={props.expandedIds}
          syntaxTheme={props.syntaxTheme ?? DEFAULT_SYNTAX_THEME}
        />
      ))}
    </Box>
  )
}

function rowKey(row: TranscriptRow, index: number): string {
  if (row.kind === 'tool') return `tool:${row.id}`
  return `${row.kind}:${index}`
}

function TranscriptItem(props: {
  row: TranscriptRow
  selected: boolean
  expandedIds?: ReadonlySet<string>
  syntaxTheme: SyntaxTheme
}) {
  const { row, selected } = props
  switch (row.kind) {
    case 'user':
      return (
        <Box marginTop={1} flexDirection="column">
          <Text bold color="cyan">You</Text>
          <Text inverse={selected}>{row.text}</Text>
        </Box>
      )
    case 'assistant':
      return <Box marginTop={1}><Text inverse={selected}>
        {renderPlainTerminalMarkdown(row.text, props.syntaxTheme).map((line, index) => (
          <Text key={index}>{index > 0 ? '\n' : ''}{renderStyledLine(line)}</Text>
        ))}
      </Text></Box>
    case 'thinking':
      return <Text dimColor inverse={selected}>{row.text}</Text>
    case 'tool': {
      const result = visibleToolResult(row, props.expandedIds)
      const collapsed = result === undefined && Boolean(row.result?.ok && row.result.content)
      const mark = row.result ? (row.result.ok ? '✓' : '✗') : '…'
      const header = (
        <Text inverse={selected}>
          <Text color={row.result ? (row.result.ok ? 'green' : 'red') : 'cyan'}>{mark}</Text>
          {` ${formatToolRow(row.name, row.input)}`}
          {collapsed ? <Text dimColor>{selected ? '  (Ctrl+O to expand)' : '  …'}</Text> : null}
        </Text>
      )
      if (result === undefined) return header
      return (
        <Box flexDirection="column">
          {header}
          <Box paddingLeft={2}>
            {row.result?.ok ? <Text dimColor>{result}</Text> : <Text color="red">{result}</Text>}
          </Box>
        </Box>
      )
    }
    case 'status':
      return <Text dimColor inverse={selected}>{row.message}</Text>
    case 'compact':
      return <Text dimColor inverse={selected}>{`compact  ${clip(row.summary, 80)}`}</Text>
    case 'error':
      return <Text color="red" inverse={selected}>{row.message}</Text>
  }
}

export function renderStyledLine({ text, ranges = [] }: StyledLine, highlight?: { start: number; end: number }) {
  if (!ranges.length && !highlight) return text
  const boundaries = new Set([0, text.length])
  for (const { start, end } of ranges) boundaries.add(start).add(end)
  if (highlight) boundaries.add(highlight.start).add(highlight.end)
  const offsets = [...boundaries].sort((a, b) => a - b)
  let rangeIndex = 0
  return offsets.slice(0, -1).map((offset, i) => {
    while (rangeIndex < ranges.length && ranges[rangeIndex]!.end <= offset) rangeIndex++
    const range = ranges[rangeIndex]
    const style = range && range.start <= offset ? range.style : undefined
    const inverse = highlight && offset >= highlight.start && offset < highlight.end ? true : undefined
    return <Text key={offset} {...style} {...(inverse ? { inverse } : {})}>{text.slice(offset, offsets[i + 1])}</Text>
  })
}
