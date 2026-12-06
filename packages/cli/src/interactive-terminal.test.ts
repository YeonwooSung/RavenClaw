import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { openInteractiveTerminal, type TerminalScreen } from './interactive-terminal'

const supportsPty = 'Terminal' in Bun && Bun.semver.satisfies(Bun.version, '>=1.3.14') && process.platform !== 'win32'

test.skipIf(!supportsPty)('starts a real PTY in the requested directory and renders a resized screen', async () => {
  let screen: TerminalScreen = { lines: [] }
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'raven-pty-'))
  try {
    const terminal = openInteractiveTerminal({
      cwd,
      columns: 40,
      rows: 12,
      shell: '/bin/sh',
      onScreen(next) { screen = next },
    })
    try {
      terminal.resize(52, 10)
      terminal.write("test -t 0 && printf 'TTY-OK:%s\\n' \"${PWD##*/}\"; stty size; printf '\\033[2K\\rCLEAN-LINE\\n'\n")
      const expected = [`TTY-OK:${basename(cwd)}`, '10 52', 'CLEAN-LINE']
      for (let i = 0; i < 200 && !expected.every((line) => screen.lines.includes(line)); i++) await Bun.sleep(10)
      for (const line of expected) expect(screen.lines).toContain(line)
      expect(screen.lines.join('\n')).not.toContain('\x1b')

      terminal.write("printf '%s\\n' FOREGROUND-RUNNING; exec sleep 8 | cat\n")
      for (let i = 0; i < 100 && !screen.lines.includes('FOREGROUND-RUNNING'); i++) await Bun.sleep(10)
      expect(screen.lines).toContain('FOREGROUND-RUNNING')
      terminal.write('\x03')
      await Bun.sleep(100)
      terminal.write("printf '%s\\n' SHELL-STILL-RUNNING\n")
      for (let i = 0; i < 100 && !screen.lines.includes('SHELL-STILL-RUNNING'); i++) await Bun.sleep(10)
      expect(screen.lines).toContain('SHELL-STILL-RUNNING')

      terminal.write('exit 7\n')
      for (let i = 0; i < 100 && screen.exitCode === undefined; i++) await Bun.sleep(10)
      expect(screen.exitCode).toBe(7)
    } finally {
      terminal.close()
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
