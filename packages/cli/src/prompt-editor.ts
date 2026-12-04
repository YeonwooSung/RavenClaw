import type { Key } from 'ink'
import { SLASH_COMMANDS } from './commands'

export interface PromptDraft {
  text: string
  cursor: number
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export function promptDraft(text = ''): PromptDraft {
  return { text, cursor: text.length }
}

function splicePrompt(draft: PromptDraft, start: number, end: number, inserted = ''): PromptDraft {
  const text = draft.text.slice(0, start) + inserted + draft.text.slice(end)
  const offset = start + inserted.length
  const segment = graphemes.segment(text).containing(offset)
  // An edit can join adjacent characters into a single grapheme.
  const cursor = segment && segment.index < offset ? segment.index + segment.segment.length : offset
  return { text, cursor }
}

function insertPromptText(draft: PromptDraft, input: string): PromptDraft {
  const text = input.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
  return splicePrompt(draft, draft.cursor, draft.cursor, text)
}

export function graphemeAt(text: string, cursor: number): string {
  return graphemes.segment(text).containing(cursor)?.segment ?? ''
}

export function editPrompt(draft: PromptDraft, input: string, key: Key): PromptDraft {
  const { text, cursor } = draft
  const previous = () => graphemes.segment(text).containing(cursor - 1)?.index ?? 0
  if (key.leftArrow) return { text, cursor: previous() }
  if (key.rightArrow) return { text, cursor: cursor + graphemeAt(text, cursor).length }
  if (key.backspace || key.delete) return splicePrompt(draft, previous(), cursor)
  if (key.ctrl && input === 'd') {
    return splicePrompt(draft, cursor, cursor + graphemeAt(text, cursor).length)
  }
  if (key.ctrl && input === 'a') return { text, cursor: lineStart(draft) }
  if (key.ctrl && input === 'e') return { text, cursor: lineEnd(draft) }
  if (input === '\n' || (!key.return && input === '\r') || (key.shift && input === '[13;2u') ||
      (key.ctrl && input === 'j')) {
    return insertPromptText(draft, '\n')
  }
  if (input && !key.ctrl && !key.meta && !key.tab && !key.return) {
    return insertPromptText(draft, input)
  }
  return draft
}

export function movePromptLine(draft: PromptDraft, direction: -1 | 1): PromptDraft | undefined {
  const { text, cursor } = draft
  const start = lineStart(draft)
  const end = lineEnd(draft)
  if ((direction < 0 && start === 0) || (direction > 0 && end === text.length)) return undefined
  const targetStart = direction < 0 ? lineStart({ text, cursor: start - 1 }) : end + 1
  const targetEnd = direction < 0 ? start - 1 : lineEnd({ text, cursor: targetStart })
  const column = [...graphemes.segment(text.slice(start, cursor))].length
  const target = [...graphemes.segment(text.slice(targetStart, targetEnd))][column]
  return { text, cursor: target ? targetStart + target.index : targetEnd }
}

function lineStart({ text, cursor }: PromptDraft): number {
  return cursor === 0 ? 0 : text.lastIndexOf('\n', cursor - 1) + 1
}

function lineEnd({ text, cursor }: PromptDraft): number {
  const end = text.indexOf('\n', cursor)
  return end === -1 ? text.length : end
}

export function slashSuggestions(text: string): Array<{ name: string; summary: string }> {
  if (!/^\/[\w?-]*$/.test(text)) return []
  const prefix = text.slice(1).toLowerCase()
  const names = SLASH_COMMANDS.flatMap((command) =>
    [command.name, ...(prefix ? command.aliases ?? [] : [])]
      .filter((name) => name.startsWith(prefix))
      .map((name) => ({ name, summary: command.summary })),
  )
  const exact = names.findIndex(({ name }) => name === prefix)
  if (exact > 0) names.unshift(...names.splice(exact, 1))
  return names
}
