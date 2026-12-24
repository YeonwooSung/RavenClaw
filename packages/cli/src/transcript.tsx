import { Box, Text } from 'ink'
import { DEFAULT_SYNTAX_THEME, isRestoredNotes, midTurnKind, type Message, type StreamEvent, type SyntaxTheme, type ToolResult } from '@ravenclaw/core'
import { renderPlainTerminalMarkdown, type StyledLine } from './terminal-markdown'
import { displayText } from './terminal-layout'

export type TranscriptRow =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; id: string; name: string; input: unknown; result?: ToolResult; progress?: string; taskLabel?: string }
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
  if (row.name === 'Agent' && dispatchedTaskId(content)) return undefined
  if (row.name === 'TaskOutput') {
    const task = parseTaskOutput(row, content)
    if (task) return task.output ? clipToolResult(task.output) : undefined
    if (content.startsWith('TaskOutput failed: ')) return clipToolResult(content.slice('TaskOutput failed: '.length))
  }
  if (row.result?.ok && isCompactTool(row.name) && expandedIds?.has(row.id) !== true) return undefined
  return clipToolResult(content)
}

type ToolRow = Extract<TranscriptRow, { kind: 'tool' }>

export function formatTranscriptTool(row: ToolRow): { label: string; mark: string; color: string; failed: boolean } {
  let label = formatToolRow(row.name, row.input)
  const content = row.result?.content ?? ''
  let status = row.result ? row.result.ok ? 'completed' : 'failed' : 'running'
  let dispatched = false
  if (row.name === 'Agent') {
    const taskId = dispatchedTaskId(content)
    if (taskId) {
      label += ' · Started in background'
      dispatched = true
    } else if (/^(?:Agent failed:|Unknown subagent:|Subagent '.+' is not spawnable|incomplete:|persist_failed:)/.test(content)) {
      status = 'failed'
    } else if (content.startsWith('aborted:')) {
      status = 'killed'
    }
  } else if (row.name === 'TaskOutput' || row.name === 'TaskStop' || row.name === 'TaskSteer') {
    if (row.taskLabel) label = `${taskAction(row.name)} · ${row.taskLabel}`
    const task = row.name === 'TaskOutput' ? parseTaskOutput(row, content) : undefined
    if (task) {
      status = task.status
      const state = task.status === 'running' ? 'Running' : task.status === 'completed' ? 'Completed'
        : task.status === 'killed' ? 'Stopped' : 'Failed'
      label += ` · ${state}${task.timedOut ? ' (wait timed out)' : ''}`
    } else if (content.startsWith(`${row.name} failed:`)) status = 'failed'
  }
  const failed = status === 'failed'
  const mark = dispatched ? '↗' : failed ? '✗' : status === 'killed' ? '■' : status === 'completed' ? '✓' : '…'
  const color = failed ? 'red' : status === 'killed' ? 'yellow' : status === 'completed' && !dispatched ? 'green' : 'cyan'
  return { label, mark, color, failed }
}

function dispatchedTaskId(content: string): string | undefined {
  if (!content.startsWith('{') || !content.includes('"dispatched"')) return undefined
  try {
    const handle = JSON.parse(content)
    if (handle?.status === 'dispatched' && typeof handle.taskId === 'string' && typeof handle.childSessionId === 'string') {
      return handle.taskId
    }
  } catch {
    // Agent results may be arbitrary text.
  }
  return undefined
}

function parseTaskOutput(row: ToolRow, content: string) {
  const match = /^task \S+  (running|completed|failed|killed)(?:\n|$)/.exec(content)
  const status = match?.[1]
  if (!match || status === undefined) return undefined
  let output = content.slice(match[0].length)
  const block = (row.input as { block?: unknown } | null | undefined)?.block === true
  const timedOut = status === 'running' && block && output.split('\n', 1)[0] === 'timed out waiting for completion'
  if (timedOut) output = output.replace(/^timed out waiting for completion\n?/, '')
  if (status !== 'running') {
    const exit = /^exit_code=(-?\d+)(?:\n|$)/.exec(output)
    if (exit) output = (exit[1] === '0' ? '' : `Exit code ${exit[1]}\n`) + output.slice(exit[0].length)
  }
  return { status, timedOut, output: output.trimEnd() }
}

function taskAction(name: string): string {
  return name === 'TaskOutput' ? 'Task output' : name === 'TaskStop' ? 'Stop task' : 'Message task'
}

function taskIdFromInput(name: string, input: unknown): string | undefined {
  if (name !== 'TaskOutput' && name !== 'TaskStop' && name !== 'TaskSteer') return undefined
  const args = input as { task_id?: unknown; taskId?: unknown } | null | undefined
  const id = name === 'TaskSteer' ? args?.taskId : args?.task_id
  return typeof id === 'string' ? id : undefined
}

export function singleLineLabel(text: string): string {
  return clip(displayText(text).replace(/\s+/g, ' ').trim(), 76)
}

function agentLabel(input: unknown): string {
  const args = input as { description?: unknown; prompt?: unknown; subagent?: unknown } | null | undefined
  const description = typeof args?.description === 'string' ? singleLineLabel(args.description) : ''
  const prompt = typeof args?.prompt === 'string' ? singleLineLabel(args.prompt) : ''
  const role = typeof args?.subagent === 'string' ? singleLineLabel(args.subagent) : ''
  return description || prompt || role
}

function toolCallRow(rows: TranscriptRow[], id: string, name: string, input: unknown): ToolRow {
  const row: ToolRow = { kind: 'tool', id, name, input }
  const taskId = taskIdFromInput(name, input)
  if (taskId) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const item = rows[i]
      if (item?.kind !== 'tool' || !item.result?.ok || !item.result.content.includes(taskId)) continue
      if (item.name === 'Agent' && dispatchedTaskId(item.result.content) === taskId) {
        const label = agentLabel(item.input)
        if (label) row.taskLabel = label
        break
      }
      if (item.name === 'Bash' && item.result.content.split('\n', 1)[0] === `started background task ${taskId}`) {
        row.taskLabel = formatToolRow(item.name, item.input)
        break
      }
    }
  }
  return row
}

export function formatToolRow(name: string, input: unknown): string {
  if (name === 'Agent') {
    const batch = (input as { agents?: unknown } | null | undefined)?.agents
    if (Array.isArray(batch) && batch.length > 0) return `Subagents · ${batch.length} in parallel`
    const title = agentLabel(input)
    return title ? `Subagent · ${title}` : 'Subagent'
  }
  if (name === 'TaskOutput' || name === 'TaskStop' || name === 'TaskSteer') {
    const id = taskIdFromInput(name, input)
    return id ? `${taskAction(name)} · ${singleLineLabel(id)}` : taskAction(name)
  }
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
        toolCallRow(rows, event.id, event.name, event.input),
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
          ? { kind: 'tool', id: row.id, name: row.name, input: row.input, result: event.result,
              ...(row.taskLabel !== undefined ? { taskLabel: row.taskLabel } : {}) }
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
      if (isRestoredNotes(msg)) rows.push({ kind: 'status', message: 'notes restored after compaction' })
      else if (text && midTurnKind(msg) === 'hint') rows.push({ kind: 'status', message: text })
      else if (text) rows.push({ kind: 'user', text })
      continue
    }
    if (msg.role === 'assistant') {
      for (const block of msg.blocks) {
        if (block.type === 'text' && block.text) {
          rows.push({ kind: 'assistant', text: block.text })
        } else if (block.type === 'thinking' && block.text) {
          rows.push({ kind: 'thinking', text: block.text })
        } else if (block.type === 'tool_use') {
          rows.push(toolCallRow(rows, block.id, block.name, block.input))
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
  expandedIds?: ReadonlySet<string> | undefined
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
      const collapsed = result === undefined && isCompactTool(row.name) && Boolean(row.result?.ok && row.result.content)
      const { label, mark, color, failed } = formatTranscriptTool(row)
      const header = (
        <Text inverse={selected}>
          <Text color={color}>{mark}</Text>
          {` ${label}`}
          {collapsed ? <Text dimColor>{selected ? '  (Ctrl+O to expand)' : '  …'}</Text> : null}
        </Text>
      )
      if (result === undefined) return header
      return (
        <Box flexDirection="column">
          {header}
          <Box paddingLeft={2}>
            {failed ? <Text color="red">{result}</Text> : <Text dimColor>{result}</Text>}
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
