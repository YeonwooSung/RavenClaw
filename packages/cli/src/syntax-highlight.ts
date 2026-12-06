import type { SyntaxTheme } from '@ravenclaw/core'
import Prism, { type Token } from 'prismjs'
import 'prismjs/components/prism-bash'
import 'prismjs/components/prism-go'
import 'prismjs/components/prism-json'
import 'prismjs/components/prism-python'
import 'prismjs/components/prism-rust'
import 'prismjs/components/prism-sql'
import 'prismjs/components/prism-typescript'
import 'prismjs/components/prism-jsx'
import 'prismjs/components/prism-tsx'
import 'prismjs/components/prism-yaml'
import { stripVTControlCharacters } from 'node:util'

export const SYNTAX_THEME_LABELS: Record<SyntaxTheme, string> = {
  dark: 'Colors for dark backgrounds',
  light: 'Colors for light backgrounds',
  off: 'Plain code',
}

const PALETTES = {
  dark: { keyword: 'magentaBright', string: 'greenBright', literal: 'yellowBright', name: 'cyanBright', comment: 'gray' },
  light: { keyword: 'magenta', string: 'green', literal: 'red', name: 'blue', comment: 'gray' },
} as const

type Role = keyof typeof PALETTES.dark
type Color = (typeof PALETTES)[keyof typeof PALETTES][Role]
type Paint = (color: Color, text: string) => string

const ANSI_COLORS: Record<Color, number> = {
  magentaBright: 95, greenBright: 92, yellowBright: 93, cyanBright: 96, gray: 90,
  magenta: 35, green: 32, red: 31, blue: 34,
}

const TOKEN_ROLES = new Map<string, Role>([
  ['keyword', 'keyword'], ['atrule', 'keyword'], ['important', 'keyword'],
  ['string', 'string'], ['char', 'string'], ['attr-value', 'string'], ['regex', 'string'],
  ['number', 'literal'], ['boolean', 'literal'], ['constant', 'literal'],
  ['function', 'name'], ['class-name', 'name'], ['builtin', 'name'], ['tag', 'name'],
  ['property', 'name'], ['attr-name', 'name'], ['selector', 'name'], ['variable', 'name'],
  ['comment', 'comment'], ['prolog', 'comment'], ['doctype', 'comment'],
])

const LANGUAGE_ALIASES = new Map([
  ['sh', 'bash'], ['shell', 'bash'], ['zsh', 'bash'], ['yml', 'yaml'], ['py', 'python'], ['rs', 'rust'],
])

export function paintCode(text: string, language: string | undefined, theme: SyntaxTheme, paint: Paint): string {
  if (theme === 'off' || !language || text.length > 20_000) return text
  const id = language.toLowerCase()
  const name = LANGUAGE_ALIASES.get(id) ?? id
  if (!Object.hasOwn(Prism.languages, name)) return text
  const grammar = Prism.languages[name]
  if (!grammar || typeof grammar !== 'object') return text
  const palette = PALETTES[theme]
  const render = (piece: string | Token, inherited?: Role): string => {
    if (typeof piece === 'string') {
      if (!inherited) return piece
      // Close styling on each line so code gutters and terminal newlines stay unstyled.
      return piece.split('\n').map((line) => line ? paint(palette[inherited], line) : line).join('\n')
    }
    let role = TOKEN_ROLES.get(piece.type)
    for (const alias of typeof piece.alias === 'string' ? [piece.alias] : piece.alias ?? []) {
      role ??= TOKEN_ROLES.get(alias)
    }
    const content = Array.isArray(piece.content) ? piece.content : [piece.content]
    return content.map((child) => render(child, role ?? inherited)).join('')
  }
  try {
    return Prism.tokenize(text, grammar).map((piece) => render(piece)).join('')
  } catch {
    return text
  }
}

export function paintFencedCode(text: string, theme: SyntaxTheme, paint: Paint): string {
  if (theme === 'off' || (!text.includes('```') && !text.includes('~~~'))) return text
  const lines = text.split('\n')
  let fence: { start: number; marker: string; language?: string } | undefined
  const paintBlock = (end: number) => {
    if (fence?.language === undefined || fence.start === end) return
    const block = lines.slice(fence.start, end).join('\n')
    const colored = paintCode(block, fence.language, theme, paint).split('\n')
    for (let i = 0; i < colored.length; i++) lines[fence.start + i] = colored[i]!
  }
  for (let i = 0; i < lines.length; i++) {
    const match = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/.exec(lines[i]!)
    if (!match) continue
    const marker = match[1]!
    const info = match[2]!.trim()
    if (fence) {
      if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length && !info) {
        paintBlock(i)
        fence = undefined
      }
    } else if (marker[0] !== '`' || !info.includes('`')) {
      const language = info.match(/^\S+/)?.[0]
      fence = { start: i + 1, marker, ...(language ? { language } : {}) }
    }
  }
  paintBlock(lines.length)
  return lines.join('\n')
}

export function colorTerminalCode(text: string, theme: SyntaxTheme): string {
  return paintFencedCode(stripVTControlCharacters(text), theme,
    (color, code) => `\x1b[${ANSI_COLORS[color]}m${code}\x1b[39m`)
}
