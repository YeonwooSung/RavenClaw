import type { TextProps } from 'ink'
import { DEFAULT_SYNTAX_THEME, type SyntaxTheme } from '@ravenclaw/core'
import { stripVTControlCharacters } from 'node:util'
import { displayText } from './terminal-layout'
import { paintCode, paintFencedCode } from './syntax-highlight'

export type TerminalStyle = Pick<TextProps, 'color' | 'bold' | 'dimColor' | 'italic' | 'underline' | 'strikethrough'>

export type StyledRange = { start: number; end: number; style: TerminalStyle }

export type StyledLine = { text: string; ranges?: StyledRange[] }

export const supportsTerminalMarkdown = typeof Bun.markdown?.render === 'function' &&
  Bun.semver.satisfies(Bun.version, '>=1.3.11')

const STYLES = {
  h: { bold: true, color: 'cyan' },
  b: { bold: true },
  i: { italic: true },
  c: { color: 'yellow' },
  l: { color: 'cyan', underline: true },
  s: { strikethrough: true },
  g: { color: 'cyan', dimColor: true },
} as const satisfies Record<string, TerminalStyle>

const STYLE_TOKENS = /\x01([a-zA-Z]+)\x04|\x02/g
const TABLE_CELL = '\x03'

function styled(style: string, text: string): string {
  return `\x01${style}\x04${text}\x02`
}

function renderTable(content: string, columns: number): string {
  const rows = content.trimEnd().split('\n').map((row) => row.split(TABLE_CELL).slice(0, -1))
  const widths: number[] = []
  const cellWidth = (cell: string) => Bun.stringWidth(cell.replace(STYLE_TOKENS, ''))
  for (const row of rows) {
    row.forEach((cell, i) => { widths[i] = Math.max(widths[i] ?? 0, cellWidth(cell)) })
  }
  const align = widths.reduce((width, next) => width + next, 0) + 3 * (widths.length - 1) <= columns
  const separator = styled('g', ' │ ')
  return rows.map((row) => row.map((cell, i) =>
    align && i < row.length - 1 ? cell + ' '.repeat(widths[i]! - cellWidth(cell)) : cell,
  ).join(separator)).join('\n') + '\n\n'
}

function safeMarkdown(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}

export function renderPlainTerminalMarkdown(text: string, theme: SyntaxTheme): StyledLine[] {
  return readStyledLines(paintFencedCode(displayText(safeMarkdown(text)), theme, styled))
}

export function renderTerminalMarkdown(text: string, columns: number, theme: SyntaxTheme = DEFAULT_SYNTAX_THEME): StyledLine[] {
  if (!supportsTerminalMarkdown) return renderPlainTerminalMarkdown(text, theme)
  const safe = safeMarkdown(text)

  // Callbacks emit style markers in sanitized text. Only Ink writes terminal styling.
  const rendered = Bun.markdown.render(safe, {
    text: displayText,
    html: displayText,
    heading: (children) => styled('h', children) + '\n\n',
    paragraph: (children) => children + '\n\n',
    strong: (children) => styled('b', children),
    emphasis: (children) => styled('i', children),
    strikethrough: (children) => styled('s', children),
    codespan: (children) => styled('c', children),
    link: (children, { href }) => {
      const target = displayText(href)
      return styled('l', children || target) + (children && children !== target ? ` (${target})` : '')
    },
    image: (children, { src }) => `[${children || 'image'}] (${displayText(src)})`,
    blockquote: (children) => children.trimEnd().split('\n')
      .map((line) => styled('g', '│ ') + line).join('\n') + '\n\n',
    // Bun passes no meta for a block that names no language.
    code: (children, meta) => {
      const language = meta?.language
      const title = language ? displayText(language) : 'code'
      const lines = paintCode(children.replace(/\n$/, ''), language, theme, styled).split('\n')
      return `${styled('g', `╭─ ${title}`)}\n${lines.map((line) => styled('g', '│ ') + line).join('\n')}\n${styled('g', '╰─')}\n\n`
    },
    list: (children, { depth }) => depth > 0 ? `\n${children.trimEnd()}` : `${children.trimEnd()}\n\n`,
    listItem: (children, { ordered, depth, start, index, checked }) => {
      const marker = checked !== undefined ? (checked ? '☑' : '☐') : ordered ? `${(start ?? 1) + index}.` : '•'
      return `${'  '.repeat(depth)}${marker} ${children.trimEnd()}\n`
    },
    hr: () => styled('g', '─'.repeat(Math.max(1, Math.min(columns, 30)))) + '\n\n',
    th: (children) => styled('b', children) + TABLE_CELL,
    td: (children) => children + TABLE_CELL,
    tr: (children) => children + '\n',
    table: (children) => renderTable(children, columns),
  }).replace(/\n+$/, '')

  return readStyledLines(rendered)
}

function readStyledLines(rendered: string): StyledLine[] {
  const lines: StyledLine[] = []
  const stack: TerminalStyle[] = []
  let line: StyledLine = { text: '' }
  let offset = 0
  const append = (segment: string) => {
    if (segment && stack.length) {
      const start = line.text.length
      const ranges = (line.ranges ??= [])
      ranges.push({ start, end: start + segment.length, style: Object.assign({}, ...stack) })
    }
    line.text += segment
  }
  for (const marker of rendered.matchAll(new RegExp(`${STYLE_TOKENS.source}|\n`, 'g'))) {
    append(rendered.slice(offset, marker.index))
    offset = marker.index + marker[0].length
    if (marker[0] === '\n') {
      lines.push(line)
      line = { text: '' }
    } else if (marker[1]) {
      stack.push(STYLES[marker[1] as keyof typeof STYLES] ?? { color: marker[1] })
    } else {
      stack.pop()
    }
  }
  append(rendered.slice(offset))
  lines.push(line)
  return lines
}
