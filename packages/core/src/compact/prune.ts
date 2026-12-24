import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildPostCompactMessages, isRestoredNotes, selectProtectedTail } from '../loop/repair'
import { planFilePath } from '../tools/plan-file'
import { loadTodos, type TodoItem } from '../tools/todo'
import type { CompactPolicy, Message, ModelProfile, NoteSource, Provider, SessionStore, UserOrToolBlock } from '../types'
import { compactSummary, mechanicalSummary } from './summarize'

const DEFAULT_TOOL_RESULT_CAP = 100_000
const MICROCOMPACT_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Bash', 'Agent'])

function textOf(msg: Message): string {
  return msg.blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

function stringField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const value = (input as Record<string, unknown>)[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function toolNameOf(messages: Message[], toolUseId: string): string | undefined {
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue
    for (const block of msg.blocks) {
      if (block.type === 'tool_use' && block.id === toolUseId) return block.name
    }
  }
  return undefined
}

function headTailPreview(text: string, head = 400, tail = 400): string {
  if (text.length <= head + tail) return text
  return `${text.slice(0, head)}\n... [truncated ${text.length} characters] ...\n${text.slice(-tail)}`
}

function microcompactStub(name: string): string {
  return `[cleared ${name} output]`
}

export function truncateRestoredText(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  return text.length <= maxChars ? text : text.slice(0, maxChars)
}

export function applyRestoreCaps(
  texts: string[],
  maxCharsPerItem: number,
  maxCharsTotal: number,
): string[] {
  const out: string[] = []
  let used = 0
  for (const text of texts) {
    if (used >= maxCharsTotal) break
    const clipped = truncateRestoredText(text, maxCharsPerItem)
    const next = truncateRestoredText(clipped, maxCharsTotal - used)
    if (next.length === 0) continue
    out.push(next)
    used += next.length
  }
  return out
}

export function applyToolResultBudget(
  messages: Message[],
  cap = DEFAULT_TOOL_RESULT_CAP,
): Message[] {
  return messages.map((msg) => {
    if (msg.role !== 'tool' || msg.persistPath) return msg
    const text = textOf(msg)
    if (text.length <= cap) return msg
    return { ...msg, blocks: [{ type: 'text', text: headTailPreview(text) }] }
  })
}

export function microcompact(messages: Message[], protectN: number): Message[] {
  // As in a compaction, the notes row takes no place in the tail.
  const [first] = selectProtectedTail(messages.filter((msg) => !isRestoredNotes(msg)), protectN)
  const cut = first ? messages.indexOf(first) : messages.length
  return messages.map((msg, index) => {
    if (index >= cut || msg.role !== 'tool') return msg
    const name = toolNameOf(messages, msg.toolUseId)
    if (!name || !MICROCOMPACT_TOOLS.has(name)) return msg
    return { ...msg, blocks: [{ type: 'text', text: microcompactStub(name) }] }
  })
}

interface RestoredNote {
  text: string
  source?: NoteSource
}

const NOTE_SEPARATOR = '\n\n'

function unchangedSinceRead(source: Extract<NoteSource, { kind: 'file' }>): boolean {
  try {
    return source.mtimeMs !== undefined && statSync(source.path).mtimeMs === source.mtimeMs
  } catch {
    return false
  }
}

/** The file and skill notes of an earlier compaction, without files that changed since they were read. */
function carriedNotes(messages: Message[]): RestoredNote[] {
  const row = messages.findLast(isRestoredNotes)
  if (row?.role !== 'user') return []
  return row.blocks.flatMap((block, index) => {
    if (block.type !== 'text' || !block.source) return []
    const { source } = block
    if (source.kind === 'file' && !unchangedSinceRead(source)) return []
    return [{ text: index === 0 ? block.text : block.text.slice(NOTE_SEPARATOR.length), source }]
  })
}

function capNotes(notes: RestoredNote[], maxCharsPerItem: number, maxCharsTotal: number): RestoredNote[] {
  // The caps only shorten texts and cut the list at its end.
  return applyRestoreCaps(notes.map((note) => note.text), maxCharsPerItem, maxCharsTotal)
    .map((text, index) => ({ ...notes[index], text }))
}

function skillKey(input: unknown): string {
  const name = stringField(input, 'name') ?? 'skill'
  const path = stringField(input, 'path')
  return path ? `${name}/${path}` : name
}

function collectRestoredNotes(
  messages: Message[],
  tailIds: Set<string>,
  compact: CompactPolicy,
  cwd?: string,
  todos?: TodoItem[],
  readCwd = cwd,
): RestoredNote[] {
  const absolute = (path: string) => (readCwd ? resolve(readCwd, path) : path)
  const results = new Map(messages.flatMap((msg) => (msg.role === 'tool' ? [[msg.toolUseId, msg] as const] : [])))
  const seenFiles = new Set<string>()
  const seenSkills = new Set<string>()
  // Anything the tail still shows needs no note.
  for (const msg of messages) {
    if (!tailIds.has(msg.id) || msg.role !== 'assistant') continue
    for (const block of msg.blocks) {
      if (block.type !== 'tool_use') continue
      if (block.name === 'Read') {
        const path = stringField(block.input, 'path')
        if (path) seenFiles.add(results.get(block.id)?.externalReadPath ?? absolute(path))
      }
      if (block.name === 'Skill') seenSkills.add(skillKey(block.input))
    }
  }

  const files: RestoredNote[] = []
  const skills: RestoredNote[] = []

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role !== 'assistant') continue
    for (const block of msg.blocks) {
      if (block.type !== 'tool_use') continue
      const result = results.get(block.id)
      if (block.name === 'Read') {
        const path = stringField(block.input, 'path')
        if (!path || !result) continue
        const target = result.externalReadPath ?? absolute(path)
        if (seenFiles.has(target)) continue
        const body = textOf(result)
        if (!body || body.startsWith('[cleared ')) continue
        seenFiles.add(target)
        files.push({
          text: `File ${path}:\n${body}`,
          source: { kind: 'file', path: target, ...(result.readMtimeMs !== undefined ? { mtimeMs: result.readMtimeMs } : {}) },
        })
      } else if (block.name === 'Skill') {
        const name = skillKey(block.input)
        if (seenSkills.has(name)) continue
        const text = stringField(block.input, 'body') ?? (result ? textOf(result) : '')
        if (!text || text.startsWith('[cleared ')) continue
        seenSkills.add(name)
        skills.push({ text: `Skill ${name}:\n${text}`, source: { kind: 'skill', name } })
      }
    }
  }

  for (const note of carriedNotes(messages)) {
    if (note.source?.kind === 'file' && !seenFiles.has(note.source.path)) {
      seenFiles.add(note.source.path)
      files.push(note)
    }
    if (note.source?.kind === 'skill' && !seenSkills.has(note.source.name)) skills.push(note)
  }

  return [
    ...capNotes(files.slice(0, compact.keepRecentFiles), compact.maxCharsPerRestoredFile, compact.maxCharsRestoredFilesTotal),
    ...capNotes(skills, compact.maxCharsPerRestoredSkill, compact.maxCharsRestoredSkillsTotal),
    ...collectPlanNote(cwd, compact, seenFiles).map((text) => ({ text })),
    ...collectTodoNote(todos, cwd).map((text) => ({ text })),
  ]
}

function collectTodoNote(todos: TodoItem[] | undefined, cwd?: string): string[] {
  const items = todos ?? (cwd ? loadTodos(cwd) : [])
  if (items.length === 0) return []
  const lines = items.map((item) => `- [${item.status}] ${item.text}`)
  return [`Todos:\n${lines.join('\n')}`]
}

function collectPlanNote(
  cwd: string | undefined,
  compact: CompactPolicy,
  seenFiles: Set<string>,
): string[] {
  if (!cwd) return []
  const relative = '.ravenclaw/plan.md'
  const path = planFilePath(cwd)
  if (seenFiles.has(path)) return []
  try {
    if (!existsSync(path)) return []
    const body = readFileSync(path, 'utf8')
    if (!body) return []
    return applyRestoreCaps(
      [`File ${relative}:\n${body}`],
      compact.maxCharsPerRestoredFile,
      compact.maxCharsRestoredFilesTotal,
    )
  } catch {
    return []
  }
}

/** One line, since the text of an error can carry a stack trace. */
export function compactFailureNotice(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return `compaction failed: ${(text.trim().split('\n')[0] || 'unknown error').slice(0, 300)}`
}

/** One block per note, so that the next compaction can keep some of them. */
function restoredNotesRow(notes: RestoredNote[]): Extract<Message, { role: 'user' }> {
  const blocks = notes.map((note, index): UserOrToolBlock => ({
    type: 'text',
    text: index === 0 ? note.text : `${NOTE_SEPARATOR}${note.text}`,
    midTurn: 'hint',
    restored: true,
    ...(note.source ? { source: note.source } : {}),
  }))
  return { id: crypto.randomUUID(), role: 'user', blocks, createdAt: Date.now() }
}

/** Leaves out todos and plan, which every compaction only writes again. */
export function withoutRewrittenNotes(messages: Message[]): Message[] {
  return messages.flatMap((msg) => {
    if (msg.role !== 'user' || !isRestoredNotes(msg)) return [msg]
    const blocks = msg.blocks.filter((block) => block.type === 'text' && block.source !== undefined)
    return blocks.length > 0 ? [{ ...msg, blocks }] : []
  })
}

/** True when the last tool calls still wait for a result, which has to be stored right after them. */
function awaitsToolResult(messages: Message[]): boolean {
  const at = messages.findLastIndex((msg) => msg.role !== 'tool')
  const last = messages[at]
  if (last?.role !== 'assistant') return false
  const settled = new Set(messages.slice(at + 1).map((msg) => (msg.role === 'tool' ? msg.toolUseId : '')))
  return last.blocks.some((block) => block.type === 'tool_use' && !settled.has(block.id))
}

/**
 * What a compaction summarises (`middle`) and keeps (`tail`). The tail starts at a row the
 * store has on its path, so that it can be the boundary. Notes of an earlier compaction are
 * in neither part; `staleNotes` are those stored after the start of the tail.
 */
export async function selectCompactSpan(opts: {
  messages: Message[]
  protectLastMessages: number
  store: SessionStore
  sessionId: string
}): Promise<{ middle: Message[]; tail: Message[]; staleNotes: string[] }> {
  const rows = opts.messages.filter((msg) => !isRestoredNotes(msg))
  let start = rows.length - selectProtectedTail(rows, opts.protectLastMessages).length
  let known: Set<string> | undefined
  try {
    const stored = await opts.store.loadMessages?.(opts.sessionId)
    if (stored) known = new Set(stored.map((msg) => msg.id))
  } catch {
    // The splice reads the same rows and reports the error.
  }
  if (known && start > 0 && start < rows.length) {
    const canStart = (msg: Message) => msg.role !== 'tool' && known.has(msg.id)
    const next = rows.findIndex((msg, at) => at >= start && canStart(msg))
    const previous = rows.slice(0, start).findLastIndex(canStart)
    if (next >= 0) start = next
    else if (previous > 0) start = previous
  }
  const tail = rows.slice(start)
  const boundary = tail[0] ? opts.messages.indexOf(tail[0]) : opts.messages.length
  const staleNotes = opts.messages
    .slice(boundary)
    .filter((msg) => isRestoredNotes(msg) && known?.has(msg.id) !== false)
    .map((msg) => msg.id)
  return { middle: rows.slice(0, start), tail, staleNotes }
}

export async function runAutocompact(opts: {
  messages: Message[]
  compact: CompactPolicy
  model: ModelProfile
  store: SessionStore
  sessionId: string
  generation: number
  summary?: string
  provider?: Provider
  signal?: AbortSignal
  cwd?: string
  /** What the paths of Read calls are relative to. Defaults to `cwd`. */
  readCwd?: string
  todos?: TodoItem[]
}): Promise<{ messages: Message[]; generation: number; inactivatedIds: string[] }> {
  const { middle, tail, staleNotes } = await selectCompactSpan({
    messages: opts.messages,
    protectLastMessages: opts.compact.protectLastMessages,
    store: opts.store,
    sessionId: opts.sessionId,
  })
  const tailIds = new Set(tail.map((msg) => msg.id))
  const summary = await resolveCompactSummary(opts, middle)
  const restored = collectRestoredNotes(
    opts.messages,
    tailIds,
    opts.compact,
    opts.cwd,
    opts.todos,
    opts.readCwd,
  )
  const built = buildPostCompactMessages(summary, tail)
  const generation = opts.generation + 1
  const inserted = built.filter((msg) => !tailIds.has(msg.id))
  await opts.store.spliceCompactPath(opts.sessionId, {
    generation,
    summaryText: summary,
    inserted,
    boundaryId: tail[0]?.id ?? null,
    ...(staleNotes.length > 0 ? { dropIds: staleNotes } : {}),
  })
  // The path is complete without the notes, so nothing is lost if this write never happens.
  if (restored.length === 0 || awaitsToolResult(built)) return { messages: built, generation, inactivatedIds: [] }
  const notes = restoredNotesRow(restored)
  try {
    await opts.store.persistUser(opts.sessionId, notes)
  } catch {
    return { messages: built, generation, inactivatedIds: [] }
  }
  return { messages: [...built, notes], generation, inactivatedIds: [] }
}

async function resolveCompactSummary(
  opts: {
    summary?: string
    compact: CompactPolicy
    model: ModelProfile
    provider?: Provider
    signal?: AbortSignal
  },
  middle: Message[],
): Promise<string> {
  if (opts.summary !== undefined) return opts.summary
  if (opts.provider) {
    return compactSummary(
      middle,
      opts.compact,
      opts.provider,
      opts.model,
      opts.signal ?? new AbortController().signal,
    )
  }
  return mechanicalSummary(middle)
}
