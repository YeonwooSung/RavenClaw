import { useLayoutEffect, useState } from 'react'
import { useStdout } from 'ink'
import { stripVTControlCharacters } from 'node:util'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export function useTerminalSize(): { columns: number; rows: number | undefined } {
  const { stdout } = useStdout()
  const read = () => ({
    columns: stdout.columns || 80,
    rows: stdout.isTTY && stdout.rows > 0 ? stdout.rows : undefined,
  })
  const [size, setSize] = useState(read)
  useLayoutEffect(() => {
    const resize = () => setSize(read())
    stdout.on('resize', resize)
    return () => { stdout.off('resize', resize) }
  }, [stdout])
  return size
}

export function displayText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}

function wrapLine(text: string, columns: number): string[] {
  if (Bun.stringWidth(text) <= columns) return [text]
  const lines: string[] = []
  let width = 0
  let line = ''
  for (const { segment } of graphemes.segment(text)) {
    const cells = Bun.stringWidth(segment)
    if (width > 0 && width + cells > columns) {
      lines.push(line)
      line = ''
      width = 0
    }
    line += segment
    width += cells
  }
  lines.push(line)
  return lines
}

export function wrapDisplayText(text: string, columns: number): string[] {
  return displayText(text).split('\n').flatMap((line) => wrapLine(line, Math.max(columns, 1)))
}

export function composerWindow(
  text: string,
  cursor: number,
  columns: number,
  maxRows: number,
): Array<{ text: string; cursor?: number }> {
  // A virtual space makes an end-of-line cursor occupy a cell, even after wrapping.
  const atLineEnd = cursor === text.length || text[cursor] === '\n'
  const before = displayText(text.slice(0, cursor))
  const full = before + (atLineEnd ? ' ' : '') + displayText(text.slice(cursor))
  const wrapped = full.split('\n').map((line) => wrapLine(line, Math.max(columns, 1)))
  const logicalLine = before.split('\n').length - 1
  let remaining = before.length - before.lastIndexOf('\n') - 1
  let row = wrapped.slice(0, logicalLine).reduce((sum, lines) => sum + lines.length, 0)
  for (const part of wrapped[logicalLine] ?? []) {
    if (remaining < part.length) break
    remaining -= part.length
    row++
  }
  const start = Math.max(0, row - maxRows + 1)
  return wrapped.flat().slice(start, start + maxRows).map((line, index) =>
    row === start + index ? { text: line, cursor: remaining } : { text: line },
  )
}
