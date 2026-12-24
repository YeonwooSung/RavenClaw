import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { headOf, tailOf } from '../cut-text'
import { estimateTokens } from '../loop/budget'
import { buildPostCompactMessages, isAssistantStub, isRestoredNotes, isSummary, selectProtectedTail, startsUserTurn } from '../loop/repair'
import { resolveToolAlias } from '../loop/pairing'
import { loadPermissionRules, ruleMatches } from '../permissions/rules'
import { untrustedProject } from '../trust'
import { planFilePath } from '../tools/plan-file'
import { isOverResultCap } from '../tools/read-lines'
import { discoverSkills } from '../tools/skill'
import { loadTodos, type TodoItem } from '../tools/todo'
import type { CompactPolicy, Message, ModelProfile, NoteSource, PermissionRule, Provider, SessionStore, UserOrToolBlock } from '../types'
import { lastCheckpoint } from '../session/checkpoint'
import { compactThreshold, hardLimit } from './policy'
import { compactSummary, mechanicalSummary } from './summarize'

const DEFAULT_TOOL_RESULT_CAP = 100_000
const MICROCOMPACT_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Bash', 'Agent'])

function textOf(msg: Message): string {
  return msg.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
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
  return `${headOf(text, head)}\n... [truncated ${text.length} characters] ...\n${tailOf(text, tail)}`
}

function microcompactStub(name: string): string {
  return `[cleared ${name} output]`
}

export function truncateRestoredText(text: string, maxChars: number): string {
  return headOf(text, maxChars)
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

function isReadResult(messages: Message[], toolUseId: string): boolean {
  const name = toolNameOf(messages, toolUseId)
  return name !== undefined && (resolveToolAlias(name, ['Read']) ?? name) === 'Read'
}

/** Cuts long results. Read has a cap of its own, and instructions can be added to its result. */
export function applyToolResultBudget(
  messages: Message[],
  cap = DEFAULT_TOOL_RESULT_CAP,
): Message[] {
  return messages.map((msg) => {
    if (msg.role !== 'tool' || msg.persistPath) return msg
    const text = textOf(msg)
    if (!isOverResultCap(text, cap) || isReadResult(messages, msg.toolUseId)) return msg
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

/**
 * The file and skill notes of an earlier compaction that may be shown again: no file that changed
 * since its Read or that a rule now denies, and no skill that is disabled or gone.
 */
async function carriedNotes(opts: {
  messages: Message[]
  store: SessionStore
  sessionId: string
  cwd?: string
}): Promise<RestoredNote[]> {
  const row = opts.messages.findLast(isRestoredNotes)
  if (row?.role !== 'user') return []
  const notes = row.blocks.flatMap((block, index) =>
    block.type === 'text' && block.source
      ? [{ text: index === 0 ? block.text : block.text.slice(NOTE_SEPARATOR.length), source: block.source }]
      : [],
  )
  if (notes.length === 0) return []
  const cwd = opts.cwd ?? process.cwd()
  let denied: PermissionRule[] | undefined
  try {
    // Only deny rules are used, and those apply in every project.
    const rules = await loadPermissionRules({
      cwd, trust: untrustedProject(cwd), store: opts.store, sessionId: opts.sessionId,
    })
    denied = [...rules.session, ...rules.user, ...rules.project].filter((rule) => rule.behavior === 'deny')
  } catch {
    // Without the rules no file can be shown to be allowed.
  }
  const skills = notes.some((note) => note.source.kind === 'skill')
    ? new Set(discoverSkills(cwd).filter((skill) => !skill.disabled).map((skill) => skill.name))
    : new Set<string>()
  return notes.filter(({ source }) => {
    if (source.kind === 'skill') return skills.has(source.name)
    if (!denied || !unchangedSinceRead(source)) return false
    return !denied.some((rule) => [source.input, source.path].some((path) => ruleMatches(rule, 'Read', { path })))
  })
}

function capNotes(notes: RestoredNote[], maxCharsPerItem: number, maxCharsTotal: number): RestoredNote[] {
  // The caps only shorten texts and cut the list at its end.
  return applyRestoreCaps(notes.map((note) => note.text), maxCharsPerItem, maxCharsTotal)
    .map((text, index) => ({ ...notes[index], text }))
}

function skillSource(input: unknown): Extract<NoteSource, { kind: 'skill' }> {
  const path = stringField(input, 'path')
  return { kind: 'skill', name: stringField(input, 'name') ?? 'skill', ...(path ? { path } : {}) }
}

function skillKey(source: Extract<NoteSource, { kind: 'skill' }>): string {
  return source.path ? `${source.name}/${source.path}` : source.name
}

function isPartialRead(input: unknown): boolean {
  const { offset, limit } = input as { offset?: unknown; limit?: unknown }
  return limit !== undefined || (offset !== undefined && offset !== 1)
}

/** The text of a call that succeeded, unless it was cleared. */
function usableText(result: Extract<Message, { role: 'tool' }> | undefined): string {
  const text = result?.ok ? textOf(result) : ''
  return text.startsWith('[cleared ') ? '' : text
}

function collectRestoredNotes(opts: {
  messages: Message[]
  tailIds: Set<string>
  carried: RestoredNote[]
  compact: CompactPolicy
  cwd?: string
  readCwd?: string
  todos?: TodoItem[]
}): RestoredNote[] {
  const { messages, compact, cwd } = opts
  const readCwd = opts.readCwd ?? cwd
  const results = new Map(messages.flatMap((msg) => (msg.role === 'tool' ? [[msg.toolUseId, msg] as const] : [])))
  // What the tail still shows needs no note. Part of a file does not stand in for all of it.
  const shownFiles = new Set<string>()
  const shownParts = new Set<string>()
  const shownSkills = new Set<string>()
  // Older copies of a file that changed after a later Read are out of date too.
  const changed = new Set<string>()
  const fileNotes: Array<{ text: string; source: Extract<NoteSource, { kind: 'file' }> }> = []
  const skillNotes: Array<{ text: string; source: Extract<NoteSource, { kind: 'skill' }> }> = []

  for (const msg of messages.toReversed()) {
    if (msg.role !== 'assistant') continue
    const kept = opts.tailIds.has(msg.id)
    for (const block of msg.blocks) {
      if (block.type !== 'tool_use') continue
      const result = results.get(block.id)
      const text = usableText(result)
      if (!result || !text) continue
      if (block.name === 'Read') {
        const input = stringField(block.input, 'path')
        if (!input) continue
        const path = result.externalReadPath ?? (readCwd ? resolve(readCwd, input) : input)
        const partial = isPartialRead(block.input)
        if (kept) {
          (partial ? shownParts : shownFiles).add(path)
          continue
        }
        const source: Extract<NoteSource, { kind: 'file' }> = {
          kind: 'file', path, input,
          ...(result.readMtimeMs !== undefined ? { mtimeMs: result.readMtimeMs } : {}),
          ...(partial ? { partial } : {}),
        }
        // Results of older versions have no mtime to compare.
        if (source.mtimeMs !== undefined && !unchangedSinceRead(source)) changed.add(path)
        else if (source.mtimeMs !== undefined || !changed.has(path)) fileNotes.push({ text: `File ${input}:\n${text}`, source })
      } else if (block.name === 'Skill') {
        const source = skillSource(block.input)
        if (kept) shownSkills.add(skillKey(source))
        else skillNotes.push({ text: `Skill ${skillKey(source)}:\n${stringField(block.input, 'body') ?? text}`, source })
      }
    }
  }
  for (const { text, source } of opts.carried) {
    if (source?.kind === 'file') fileNotes.push({ text, source })
    if (source?.kind === 'skill') skillNotes.push({ text, source })
  }

  const isCurrentCopy = (source: Extract<NoteSource, { kind: 'file' }>) => !source.partial && unchangedSinceRead(source)
  const withCopy = new Set(fileNotes.filter((note) => isCurrentCopy(note.source)).map((note) => note.source.path))
  const files = fileNotes.filter(({ source }) => {
    if (shownFiles.has(source.path)) return false
    if (!isCurrentCopy(source) && (withCopy.has(source.path) || shownParts.has(source.path))) return false
    shownFiles.add(source.path)
    return true
  })
  const skills = skillNotes.filter(({ source }) => {
    if (shownSkills.has(skillKey(source))) return false
    shownSkills.add(skillKey(source))
    return true
  })

  return [
    ...capNotes(files.slice(0, compact.keepRecentFiles), compact.maxCharsPerRestoredFile, compact.maxCharsRestoredFilesTotal),
    ...capNotes(skills, compact.maxCharsPerRestoredSkill, compact.maxCharsRestoredSkillsTotal),
    ...collectPlanNote(cwd, compact, shownFiles).map((text) => ({ text })),
    ...collectTodoNote(opts.todos, cwd).map((text) => ({ text })),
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
  return `compaction failed: ${headOf(text.trim().split('\n')[0] || 'unknown error', 300)}`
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

const SHORT_TRANSCRIPT = 12

/** A third of the rows. A very short transcript also keeps the current prompt if half of it holds that. */
function recoveryTail(messages: Message[]): number {
  const third = Math.max(1, Math.floor(messages.length / 3))
  if (messages.length >= SHORT_TRANSCRIPT) return third
  const rows = messages.filter((msg) => !isRestoredNotes(msg))
  const prompt = rows.findLastIndex(startsUserTurn)
  const fromPrompt = rows.length - prompt
  return prompt > 0 && fromPrompt <= Math.ceil(messages.length / 2) ? Math.max(third, fromPrompt) : third
}

/** When to keep fewer rows than `protectLastMessages`: always, or only if keeping that many frees nothing or too little. */
export type SmallTail = 'always' | 'if needed'

export interface CompactSpan {
  middle: Message[]
  tail: Message[]
  staleNotes: string[]
}

/**
 * What a compaction summarises (`middle`) and keeps (`tail`). The tail starts at a row the
 * store has on its path, so that it can be the boundary. Notes of an earlier compaction are
 * in neither part; `staleNotes` are those stored after the start of the tail.
 */
export async function selectCompactSpan(opts: {
  messages: Message[]
  protectLastMessages: number
  smallTail?: SmallTail
  /** The estimate that a smaller tail has to stay under. */
  limit?: number
  store: SessionStore
  sessionId: string
}): Promise<CompactSpan> {
  const rows = opts.messages.filter((msg) => !isRestoredNotes(msg))
  let start = rows.length - selectProtectedTail(rows, opts.protectLastMessages).length
  // The last prompt and an earlier summary are kept in any case, so cutting only those frees nothing.
  const frees = (cut: number) => rows.slice(0, cut).some((msg) => msg.role !== 'user' && !isAssistantStub(msg))
  const tooLarge = (cut: number) => opts.limit !== undefined && estimateTokens(rows.slice(cut)) >= opts.limit
  if (opts.smallTail === 'always' || (opts.smallTail === 'if needed' && (!frees(start) || tooLarge(start)))) {
    let keep = Math.min(opts.protectLastMessages, recoveryTail(opts.messages))
    const cutFor = (count: number) => rows.length - selectProtectedTail(rows, count).length
    // A few large rows can fill the window even then. A very short transcript keeps the current prompt.
    const shrinks = opts.messages.length >= SHORT_TRANSCRIPT
    while (shrinks && keep > 1 && tooLarge(cutFor(keep))) keep = Math.floor(keep / 2)
    const smaller = cutFor(keep)
    if (opts.smallTail === 'always' || frees(smaller)) start = smaller
  }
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
    else if (previous >= 0) start = previous
  }
  const tail = rows.slice(start)
  const boundary = tail[0] ? opts.messages.indexOf(tail[0]) : opts.messages.length
  const staleNotes = opts.messages
    .slice(boundary)
    .filter((msg) => isRestoredNotes(msg) && known?.has(msg.id) !== false)
    .map((msg) => msg.id)
  return { middle: rows.slice(0, start), tail, staleNotes }
}

/** Selects what to cut, summarises it and stores the result. Undefined when there is nothing to cut. */
export async function compactTranscript(opts: Omit<AutocompactOptions, 'summary' | 'span'> & {
  provider: Provider
  signal: AbortSignal
  smallTail?: SmallTail
}): Promise<{ messages: Message[]; generation: number; summary: string } | undefined> {
  const span = await selectCompactSpan({
    messages: opts.messages,
    protectLastMessages: opts.compact.protectLastMessages,
    ...(opts.smallTail ? { smallTail: opts.smallTail } : {}),
    limit: hardLimit(opts.model, opts.compact),
    store: opts.store,
    sessionId: opts.sessionId,
  })
  if (span.middle.length === 0) return undefined
  const summary = await compactSummary(span.middle, opts.compact, opts.provider, opts.model, opts.signal)
  opts.signal.throwIfAborted()
  const { messages, generation } = await runAutocompact({ ...opts, span, summary })
  return { messages, generation, summary }
}

const PROMPT_CAP = 20_000
const PROMPT_HEADING = '\n\nThe latest request of the user before this point, word for word:\n'

/** The last prompt as a block of the summary row, unless the tail has a prompt. Later compactions repeat the block. */
function keptPrompt(
  { middle, tail }: CompactSpan,
  model: ModelProfile,
  compact: CompactPolicy,
): UserOrToolBlock | undefined {
  if (tail.some(startsUserTurn)) return undefined
  const prompt = middle.findLast(startsUserTurn)
  if (!prompt) {
    return middle.findLast(isSummary)?.blocks.find((block) => block.type === 'text' && block.prompt === true)
  }
  const text = textOf(prompt)
  const images = prompt.blocks.filter((block) => block.type === 'image').length
  // At most half of the threshold, at four characters per token. Else a small window would compact every round.
  const cap = Math.min(PROMPT_CAP, Math.max(800, 2 * compactThreshold(model, compact)))
  const notes = [
    ...(text.length > cap ? [`[cut: this request had ${text.length} characters]`] : []),
    ...(images > 0 ? [`[images of this request that are no longer shown: ${images}]`] : []),
  ]
  const body = [truncateRestoredText(text, cap), ...notes].filter((part) => part !== '').join('\n')
  return body === '' ? undefined : { type: 'text', text: PROMPT_HEADING + body, prompt: true }
}

interface AutocompactOptions {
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
  /** Selected from `messages` when unset. */
  span?: CompactSpan
}

export async function runAutocompact(
  opts: AutocompactOptions,
): Promise<{ messages: Message[]; generation: number; inactivatedIds: string[] }> {
  const span = opts.span ?? await selectCompactSpan({
    messages: opts.messages,
    protectLastMessages: opts.compact.protectLastMessages,
    store: opts.store,
    sessionId: opts.sessionId,
  })
  const { middle, tail, staleNotes } = span
  const tailIds = new Set(tail.map((msg) => msg.id))
  const summary = await resolveCompactSummary(opts, middle)
  const restored = collectRestoredNotes({ ...opts, tailIds, carried: await carriedNotes(opts) })
  const built = buildPostCompactMessages(summary, tail, {
    checkpoint: lastCheckpoint(middle),
    prompt: keptPrompt(span, opts.model, opts.compact),
  })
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
