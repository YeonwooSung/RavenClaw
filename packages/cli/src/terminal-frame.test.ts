import { describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { canPaintFrames, changedTerminalRows, openTerminalFrame } from './terminal-frame'

describe('terminal frames', () => {
  test('updates only changed or removed lines', () => {
    expect(changedTerminalRows(['header', 'old', 'extra'], ['header', 'new'], 24, false))
      .toBe('\x1b[2;1H\x1b[2Knew\x1b[3;1H\x1b[2K')
    expect(changedTerminalRows(['same'], ['same'], 24, false)).toBe('')
  })

  test('uses the frame writer only with an interactive terminal', () => {
    const stdin = { isTTY: true }
    const stdout = { isTTY: true, rows: 24, columns: 80 }
    expect(canPaintFrames(stdin, stdout, { TERM: 'xterm-256color' })).toBe(true)
    expect(canPaintFrames(stdin, stdout, { TERM: 'xterm-256color', CI: 'true' })).toBe(false)
    expect(canPaintFrames(stdin, stdout, { TERM: 'dumb' })).toBe(false)
    expect(canPaintFrames({ isTTY: false }, stdout, { TERM: 'xterm-256color' })).toBe(false)
  })

  test('coalesces frames, repaints after resize, and returns control to the shell', async () => {
    const terminal = Object.assign(new PassThrough(), { columns: 80, rows: 3, isTTY: true })
    const chunks: string[] = []
    terminal.on('data', (chunk) => chunks.push(chunk.toString()))
    const frame = openTerminalFrame(terminal as unknown as NodeJS.WriteStream, true)
    try {
      expect(chunks).toEqual(['\x1b[?1049h\x1b[?25l\x1b[?1006h\x1b[?1000h'])
      const painted = new Promise<void>((resolve) => terminal.once('data', () => resolve()))
      frame.stdout.write('intermediate')
      frame.stdout.write('final\nfooter')
      await painted
      expect(chunks[1]).toBe('\x1b[?2026h\x1b[1;1H\x1b[2Kfinal\x1b[2;1H\x1b[2Kfooter\x1b[?2026l')

      frame.stdout.write('final\nfooter')
      await Bun.sleep(32)
      expect(chunks).toHaveLength(2)

      const resized = new Promise<void>((resolve) => terminal.once('data', () => resolve()))
      terminal.columns = 38
      terminal.rows = 4
      terminal.emit('resize')
      await resized
      expect(frame.stdout.columns).toBe(38)
      expect(chunks[2]).toContain('\x1b[4;1H\x1b[2K')

      frame.stdout.write('pending frame')
      frame.close()
      frame.close()
      await Bun.sleep(32)
      expect(chunks).toHaveLength(4)
      expect(chunks.at(-1)).toBe('\x1b[?1000l\x1b[?1006l\x1b[0m\x1b[?1049l\x1b[?25h')
      expect(chunks.join('')).not.toContain('\x1b[2J')
    } finally {
      frame.close()
    }
  })
})
