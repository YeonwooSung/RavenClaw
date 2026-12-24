import { headOf, tailOf } from '../cut-text'
import { isSummary, midTurnKind } from '../loop/repair'
import type { CompactPolicy, Message, ModelProfile, Provider } from '../types'

const SUMMARIZE_MAX_TOKENS = 1_024
const SPAN_ITEM_CHARS = 800
const EARLIER_SUMMARY_CHARS = 8_000

const SUMMARIZE_PROMPT = [
  'RavenClaw is compacting a coding-agent transcript.',
  'Write a concise factual summary of the span below.',
  'Preserve user goals and instructions, file paths, commands, outcomes, and unfinished work.',
  'Do not invent details. Do not paste raw tool dumps.',
].join(' ')

function textOf(msg: Message): string {
  return msg.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('')
}

const CUT_MARK = '[...]'
/** The lines that `mechanicalSummary` writes for tools. Words of the user that look like one get `User: ` in front. */
const TOOL_LINE = /^(?:(?:Bash|Grep|mcp__\S+) \S|(?:Read|Write|Edit|NotebookEdit|Glob|ListDir|ReadSubtree|AddDir|LSP|Skill) \S+$)/

/** Shortens a summary to its cap. The oldest lines of tools go first, then the middle of the rest. */
function cutSummary(text: string): string {
  if (text.length <= EARLIER_SUMMARY_CHARS) return text
  const lines = text.split('\n').filter((line) => line !== CUT_MARK)
  const isTool = lines.map((line) => TOOL_LINE.test(line))
  const others = lines.filter((_, at) => !isTool[at])
  let left = EARLIER_SUMMARY_CHARS - CUT_MARK.length - others.reduce((sum, line) => sum + line.length + 1, 0)
  if (left < 0) {
    const rest = others.join('\n')
    // The oldest goals are at its beginning and the latest work at its end.
    const half = Math.floor((EARLIER_SUMMARY_CHARS - CUT_MARK.length - 2) / 2)
    return `${headOf(rest, half)}\n${CUT_MARK}\n${tailOf(rest, half)}`
  }
  const lastDropped = lines.findLastIndex((line, at) => isTool[at] && (left -= line.length + 1) < 0)
  return lines.flatMap((line, at) => (at === lastDropped ? [CUT_MARK] : at < lastDropped && isTool[at] ? [] : [line])).join('\n')
}

/** What the user wrote, or an earlier summary without the prompt that is kept next to it. */
function userText(msg: Message): string {
  if (!isSummary(msg)) return headOf(textOf(msg).trim(), SPAN_ITEM_CHARS)
  return cutSummary(textOf({ ...msg, blocks: msg.blocks.filter((block) => block.type !== 'text' || !block.prompt) }).trim())
}

function stringField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const value = (input as Record<string, unknown>)[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function mechanicalSummary(messages: Message[]): string {
  const lines: string[] = []
  for (const msg of messages) {
    if (midTurnKind(msg) === 'hint') continue
    if (msg.role === 'user') {
      const text = userText(msg)
      // Marked, so that the next summary does not take these words for the line of a tool.
      if (text) lines.push(isSummary(msg) ? text : text.split('\n').map((line) => (TOOL_LINE.test(line) ? `User: ${line}` : line)).join('\n'))
      continue
    }
    if (msg.role !== 'assistant') continue
    for (const block of msg.blocks) {
      if (block.type !== 'tool_use') continue
      const path = stringField(block.input, 'path')
      const command = stringField(block.input, 'command')
      const pattern = stringField(block.input, 'pattern')
      if (path) lines.push(`${block.name} ${path}`)
      if (command) lines.push(`${block.name} ${command.trim().replace(/\s*\n\s*/g, ' ')}`)
      if (pattern) lines.push(`${block.name} ${pattern}`)
    }
  }
  return lines.length > 0 ? lines.join('\n') : 'Prior conversation compacted.'
}

function renderSpan(messages: Message[]): string {
  return messages
    .filter((msg) => midTurnKind(msg) !== 'hint')
    .map((msg) => {
      if (msg.role === 'user') return `${isSummary(msg) ? 'Earlier summary' : 'User'}: ${userText(msg)}`
      if (msg.role === 'assistant') {
        const bits: string[] = []
        for (const block of msg.blocks) {
          if (block.type === 'text' && block.text.trim()) bits.push(headOf(block.text, SPAN_ITEM_CHARS))
          if (block.type === 'tool_use') {
            const path = stringField(block.input, 'path')
            const command = stringField(block.input, 'command')
            const pattern = stringField(block.input, 'pattern')
            bits.push(
              `${block.name}${path ? ` ${path}` : ''}${command ? ` ${command}` : ''}${pattern ? ` ${pattern}` : ''}`,
            )
          }
        }
        return `Assistant: ${bits.join('; ')}`
      }
      return `Tool: ${headOf(textOf(msg), 200)}`
    })
    .join('\n')
}

export async function summarizeSpan(
  messages: Message[],
  provider: Provider,
  model: ModelProfile,
  signal: AbortSignal,
): Promise<string> {
  let text = ''
  for await (const chunk of provider.stream(
    {
      model: model.id,
      system: [{ tier: 'volatile', text: SUMMARIZE_PROMPT }],
      messages: [
        {
          id: crypto.randomUUID(),
          role: 'user',
          blocks: [{ type: 'text', text: renderSpan(messages) }],
          createdAt: Date.now(),
        },
      ],
      tools: [],
      maxTokens: SUMMARIZE_MAX_TOKENS,
    },
    signal,
  )) {
    if (chunk.type === 'text_delta') text += chunk.text
  }
  return text.trim()
}

export async function compactSummary(
  messages: Message[],
  compact: CompactPolicy,
  provider: Provider,
  model: ModelProfile,
  signal: AbortSignal,
): Promise<string> {
  if (!compact.llmSummarize) return mechanicalSummary(messages)
  const auxConfigured = compact.auxConfigured === true || compact.auxProvider !== undefined
  if (auxConfigured) {
    if (!compact.auxProvider) return mechanicalSummary(messages)
    try {
      const text = await summarizeSpan(
        messages,
        compact.auxProvider,
        compact.auxModel ?? compact.auxProvider.profile(model.id),
        signal,
      )
      if (text) return text
    } catch {
      // Aux was set: never fall back to the live coding model.
    }
    return mechanicalSummary(messages)
  }
  try {
    const text = await summarizeSpan(messages, provider, model, signal)
    if (text) return text
  } catch {
    // LLM summary is optional; mechanical notes are enough.
  }
  return mechanicalSummary(messages)
}
