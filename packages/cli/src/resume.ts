import {
  createSqliteStore,
  isRestoredNotes,
  midTurnKind,
  ravenclawHome,
  type ConfigFlags,
  type Message,
  type SessionRecord,
} from '@ravenclaw/core'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { TuiKind } from './args'
import { deleteSessionResearch } from './research-command'

function openStore(home: string) {
  return createSqliteStore(join(home, 'state.db')) as ReturnType<typeof createSqliteStore> & {
    close(): void
  }
}

export function formatSessionWhen(ms: number): string {
  return new Date(ms).toISOString()
}

export function formatResumeSessionLine(session: SessionRecord): string {
  const label =
    session.title !== undefined && session.title !== '' ? session.title : session.model
  return `${session.id.slice(0, 8)}  ${label}  ${formatSessionWhen(session.updatedAt)}`
}

export function formatResumeHint(
  sessionId: string,
  tui: TuiKind,
  flags?: Pick<ConfigFlags, 'provider' | 'bare'>,
): string {
  const parts = ['raven', 'resume', sessionId]
  if (tui === 'opentui') parts.push('--tui', tui)
  if (flags?.provider) parts.push('--provider', flags.provider)
  if (flags?.bare) parts.push('--bare')
  return `Resume this session\n  ${parts.join(' ')}\n`
}

export async function listCliSessions(opts?: {
  home?: string
  cwd?: string
  limit?: number
}): Promise<SessionRecord[]> {
  const home = opts?.home ?? ravenclawHome()
  if (statSync(join(home, 'state.db'), { throwIfNoEntry: false }) === undefined) return []
  const store = openStore(home)
  try {
    return await store.listSessions({
      cwd: opts?.cwd ?? process.cwd(),
      parentSessionId: null,
      limit: opts?.limit ?? 20,
    })
  } finally {
    store.close()
  }
}

function clip(text: string): string {
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

export function formatMessageLine(message: Message): string {
  if (isRestoredNotes(message)) return `hint: ${clip(textOf(message))}`
  if (message.role === 'user') return `${midTurnKind(message) ?? 'user'}: ${textOf(message)}`
  if (message.role === 'assistant') {
    const tools = message.blocks.filter((b) => b.type === 'tool_use')
    const text = textOf(message)
    if (tools.length === 0) return `assistant: ${text}`
    const names = tools.map((b) => (b.type === 'tool_use' ? b.name : '')).join(', ')
    return text === '' ? `assistant: [${names}]` : `assistant: ${text} [${names}]`
  }
  return `tool(${message.ok ? 'ok' : 'err'}): ${clip(textOf(message))}`
}

export function formatSessionTranscript(
  session: SessionRecord,
  messages: Message[],
): string {
  const header = formatResumeSessionLine(session)
  const body = messages.map(formatMessageLine).join('\n')
  return body === '' ? header : `${header}\n${body}`
}

export function formatSessionMarkdown(
  session: SessionRecord,
  messages: Message[],
): string {
  const title =
    session.title !== undefined && session.title !== '' ? session.title : session.model
  const lines = [
    `# ${title}`,
    '',
    `- id: \`${session.id}\``,
    `- updated: ${formatSessionWhen(session.updatedAt)}`,
    `- model: ${session.model}`,
    '',
  ]
  for (const message of messages) {
    if (message.role === 'user') {
      lines.push(midTurnKind(message) === 'hint' ? '## Hint' : '## User', '', textOf(message), '')
      continue
    }
    if (message.role === 'assistant') {
      const tools = message.blocks.filter((b) => b.type === 'tool_use')
      const text = textOf(message)
      const names = tools.map((b) => (b.type === 'tool_use' ? b.name : '')).join(', ')
      lines.push('## Assistant', '')
      if (text !== '') lines.push(text, '')
      if (names !== '') lines.push(`Tools: ${names}`, '')
      continue
    }
    const body = textOf(message)
    lines.push(`### Tool (${message.ok ? 'ok' : 'err'})`, '', '```', body, '```', '')
  }
  return lines.join('\n').trimEnd() + '\n'
}

export async function applySessionTitle(
  store: { upsertSession: (session: SessionRecord) => Promise<void> },
  session: SessionRecord,
  title: string,
): Promise<void> {
  session.title = title
  session.updatedAt = Date.now()
  await store.upsertSession(session)
}

export function parseTitleArg(raw: string): { id: string; title: string } | undefined {
  const trimmed = raw.trim()
  const space = trimmed.search(/\s/)
  if (space <= 0) return undefined
  const id = trimmed.slice(0, space).trim()
  const title = trimmed.slice(space).trim()
  if (id === '' || title === '') return undefined
  return { id, title }
}

export async function titleCliSession(
  raw: string,
  opts?: { home?: string },
): Promise<{ id: string; title: string } | { error: string }> {
  const parsed = parseTitleArg(raw)
  if (!parsed) return { error: 'usage: raven title <session-id> <title>' }
  const home = opts?.home ?? ravenclawHome()
  const store = openStore(home)
  try {
    const resolved = await resolveSessionId(store, parsed.id)
    if (typeof resolved !== 'string') return resolved
    const loaded = await store.loadSession(resolved)
    const next = { ...loaded.session, title: parsed.title, updatedAt: Date.now() }
    await store.upsertSession(next)
    return { id: resolved, title: parsed.title }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  } finally {
    store.close()
  }
}

export async function exportCliSession(
  prefix: string,
  opts?: { home?: string },
): Promise<{ text: string } | { error: string }> {
  const id = prefix.trim()
  if (id === '') return { error: 'usage: raven export <session-id>' }
  const home = opts?.home ?? ravenclawHome()
  const store = openStore(home)
  try {
    const resolved = await resolveSessionId(store, id)
    if (typeof resolved !== 'string') return resolved
    const loaded = await store.loadSession(resolved)
    return { text: formatSessionMarkdown(loaded.session, loaded.messages) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  } finally {
    store.close()
  }
}

export async function deleteCliSession(
  prefix: string,
  opts?: { home?: string; researchPath?: string },
): Promise<{ id: string } | { error: string }> {
  const id = prefix.trim()
  if (id === '') return { error: 'usage: raven rm <session-id>' }
  const home = opts?.home ?? ravenclawHome()
  const store = openStore(home)
  try {
    const resolved = await resolveSessionId(store, id)
    if (typeof resolved !== 'string') return resolved
    await store.deleteSession(resolved)
    try {
      deleteSessionResearch(resolved, opts?.researchPath)
    } catch {
      return {
        error: `Deleted session ${resolved}, but could not delete its research records.\nRetry with raven research purge ${resolved}`,
      }
    }
    return { id: resolved }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  } finally {
    store.close()
  }
}

export async function showCliSession(
  prefix: string,
  opts?: { home?: string },
): Promise<{ text: string } | { error: string }> {
  const id = prefix.trim()
  if (id === '') return { error: 'usage: raven show <session-id>' }
  const home = opts?.home ?? ravenclawHome()
  const store = openStore(home)
  try {
    const resolved = await resolveSessionId(store, id)
    if (typeof resolved !== 'string') return resolved
    const loaded = await store.loadSession(resolved)
    return { text: formatSessionTranscript(loaded.session, loaded.messages) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  } finally {
    store.close()
  }
}

export async function resolveCliSessionId(
  prefix: string,
  opts?: { home?: string },
): Promise<string | { error: string }> {
  const id = prefix.trim()
  if (id === '') return { error: 'usage: raven resume <session-id>' }
  const home = opts?.home ?? ravenclawHome()
  const store = openStore(home)
  try {
    return await resolveSessionId(store, id)
  } finally {
    store.close()
  }
}

async function resolveSessionId(
  store: { loadSession: (id: string) => Promise<unknown>; listSessions: (f?: object) => Promise<SessionRecord[]> },
  prefix: string,
): Promise<string | { error: string }> {
  try {
    await store.loadSession(prefix)
    return prefix
  } catch {
    /* prefix search */
  }
  const rows = await store.listSessions({ limit: 200 })
  const hits = rows.filter((row) => row.id === prefix || row.id.startsWith(prefix))
  if (hits.length === 1 && hits[0]) return hits[0].id
  if (hits.length === 0) return { error: `session not found: ${prefix}` }
  return { error: `ambiguous session id: ${prefix}` }
}

function textOf(message: Message): string {
  return message.blocks
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('')
}
