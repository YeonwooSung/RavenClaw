import { Terminal } from '@xterm/headless'

export interface TerminalScreen {
  lines: string[]
  cursor?: { row: number; start: number; end: number }
  exitCode?: number
}

export interface InteractiveTerminal {
  write(input: string): void
  resize(columns: number, rows: number): void
  scroll(direction: number): void
  close(): void
}

export type OpenTerminal = (options: {
  cwd: string
  columns: number
  rows: number
  shell?: string
  onScreen(screen: TerminalScreen): void
}) => InteractiveTerminal

// Bun's PTY is optional so the rest of the CLI can run on older Bun versions.
interface Pty {
  write(input: string): number
  resize(columns: number, rows: number): void
  close(): void
}

interface PtyRuntime {
  Terminal?: unknown
  spawn(command: string[], options: {
    cwd: string
    env: NodeJS.ProcessEnv
    terminal: { cols: number; rows: number; data(terminal: Pty, data: Uint8Array): void }
  }): { terminal: Pty; exited: Promise<number>; kill(signal?: number | NodeJS.Signals): void }
}

export const openInteractiveTerminal: OpenTerminal = ({ cwd, columns, rows, shell, onScreen }) => {
  const runtime = Bun as unknown as PtyRuntime
  if (!runtime.Terminal || !Bun.semver.satisfies(Bun.version, '>=1.3.14')) {
    throw new Error('The terminal pane requires Bun 1.3.14 or newer.')
  }

  const emulator = new Terminal({ cols: columns, rows, scrollback: 1000, allowProposedApi: true })
  let closed = false
  let exitCode: number | undefined
  let paint: ReturnType<typeof setTimeout> | undefined

  const publish = () => {
    paint = undefined
    const buffer = emulator.buffer.active
    const lines = Array.from({ length: emulator.rows }, (_, row) =>
      buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '')
    const row = buffer.baseY + buffer.cursorY - buffer.viewportY
    if (exitCode !== undefined) {
      onScreen({ lines, exitCode })
      return
    }
    const line = row >= 0 && row < lines.length ? buffer.getLine(buffer.baseY + buffer.cursorY) : undefined
    if (!line) {
      onScreen({ lines })
      return
    }
    const column = Math.min(emulator.cols - 1, buffer.cursorX)
    const width = Math.max(1, line.getCell(column)?.getWidth() ?? 1)
    const start = line.translateToString(false, 0, column).length
    const end = line.translateToString(false, 0, column + width).length
    const visible = lines[row] ?? ''
    lines[row] = visible.padEnd(end)
    onScreen({ lines, cursor: { row, start, end } })
  }
  const schedule = () => {
    if (!closed && paint === undefined) paint = setTimeout(publish, 16)
  }

  const windows = process.platform === 'win32'
  const executable = shell ?? (windows ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/sh')
  const command = windows ? [executable] : [executable, '-i']
  let processHandle: ReturnType<PtyRuntime['spawn']>
  try {
    // The spawn-owned PTY becomes the child's controlling terminal for job control.
    processHandle = runtime.spawn(command, {
      cwd,
      env: { ...process.env, TERM: 'xterm-256color' },
      terminal: {
        cols: columns,
        rows,
        data(_terminal, bytes) {
          if (!closed) emulator.write(bytes, schedule)
        },
      },
    })
  } catch (error) {
    emulator.dispose()
    throw error
  }
  const terminal = processHandle.terminal
  const send = (input: string) => {
    if (!closed && exitCode === undefined) terminal.write(input)
  }
  emulator.onData(send)
  void processHandle.exited.then((code) => {
    exitCode = code
    if (!closed) terminal.close()
    schedule()
  })
  schedule()

  return {
    write: send,
    resize(nextColumns, nextRows) {
      if (closed || (emulator.cols === nextColumns && emulator.rows === nextRows)) return
      emulator.resize(nextColumns, nextRows)
      if (exitCode === undefined) terminal.resize(nextColumns, nextRows)
      schedule()
    },
    scroll(direction) {
      if (closed) return
      emulator.scrollLines(direction * Math.max(1, emulator.rows - 1))
      schedule()
    },
    close() {
      if (closed) return
      closed = true
      if (paint !== undefined) clearTimeout(paint)
      try {
        if (exitCode === undefined) {
          terminal.close()
          processHandle.kill(windows ? undefined : 'SIGHUP')
        }
      } finally {
        emulator.dispose()
      }
    },
  }
}
