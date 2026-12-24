import { expect, test } from 'bun:test'
import { safeName, safeNames, safeText } from './safe-text'

test('control, bidirectional and invisible characters are shown as code points', () => {
  const unsafe = ['\0', '\x07', '\n', '\x1b', '\x7f', '\x85', '\x9b', '\u00a0', '\u00ad', '\u061c', '\u200b', '\u200d', '\u200f', '\u2028', '\u202e', '\u2066', '\ufeff', '\ud800', '\u{e0041}']
  for (const char of unsafe) expect(safeText(`a${char}b`)).toBe(`a\\u{${char.codePointAt(0)!.toString(16)}}b`)
  expect(safeText('/home/김 😀/a-b')).toBe('/home/김 😀/a-b')
})

test('names are clipped and capped', () => {
  expect(safeName('x'.repeat(80))).toBe('x'.repeat(80))
  expect(safeName('x'.repeat(3000))).toBe(`${'x'.repeat(80)}…`)
  expect(safeName('\x1b'.repeat(80)).length).toBe(81)
  expect(safeNames(['a', 'b'])).toBe('a, b')
  expect(safeNames(Array.from({ length: 900 }, (_, i) => `n${i}`))).toBe('n0, n1, n2, n3, n4, n5, and 894 more')
})
