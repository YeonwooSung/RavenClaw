import { Writable } from 'node:stream'

const FRAME_MS = 16
const ENTER_SCREEN = '\x1b[?1049h\x1b[?25l\x1b[?1006h\x1b[?1000h'
const LEAVE_SCREEN = '\x1b[?1000l\x1b[?1006l\x1b[0m\x1b[?1049l\x1b[?25h'
const BEGIN_UPDATE = '\x1b[?2026h'
const END_UPDATE = '\x1b[?2026l'

export function canPaintFrames(
  stdin: Pick<NodeJS.ReadStream, 'isTTY'>,
  stdout: Pick<NodeJS.WriteStream, 'isTTY' | 'columns' | 'rows'>,
  env: NodeJS.ProcessEnv,
): boolean {
  // Match the CI cases where Ink intentionally uses log output.
  const ci = env.CI !== '0' && env.CI !== 'false' &&
    ('CI' in env || 'CONTINUOUS_INTEGRATION' in env || Object.keys(env).some((key) => key.startsWith('CI_')))
  return stdin.isTTY === true && stdout.isTTY === true && stdout.columns > 0 && stdout.rows > 0 &&
    Boolean(env.TERM && env.TERM !== 'dumb' && !ci)
}

export function changedTerminalRows(
  previous: readonly string[],
  next: readonly string[],
  height: number,
  repaint: boolean,
): string {
  const end = repaint ? height : Math.min(height, Math.max(previous.length, next.length))
  let output = ''
  for (let index = 0; index < end; index++) {
    const before = previous[index] ?? ''
    const after = next[index] ?? ''
    if (repaint || before !== after) output += `\x1b[${index + 1};1H\x1b[2K${after}`
  }
  return output
}

export function openTerminalFrame(terminal: NodeJS.WriteStream, synchronized: boolean) {
  let active = true
  let blocked = false
  let repaint = false
  let previous: string[] = []
  let latest: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const schedule = () => {
    if (!active || blocked || latest === undefined || timer !== undefined) return
    timer = setTimeout(paint, FRAME_MS)
  }

  const flushOnDrain = () => {
    blocked = false
    schedule()
  }

  function write(data: string) {
    if (terminal.write(data) || blocked) return
    blocked = true
    terminal.once('drain', flushOnDrain)
  }

  function paint() {
    timer = undefined
    if (!active || blocked || latest === undefined || terminal.rows < 1) return
    const next = latest.split('\n').slice(0, terminal.rows)
    const changes = changedTerminalRows(previous, next, terminal.rows, repaint)
    previous = next
    repaint = false
    if (changes) write(synchronized ? BEGIN_UPDATE + changes + END_UPDATE : changes)
  }

  // Ink's debug output gives us complete styled frames through its stdout option.
  // Expose the terminal dimensions without intercepting the real stdout stream.
  const output = new Writable({
    decodeStrings: false,
    write(chunk: string | Buffer, _encoding, done) {
      latest = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      schedule()
      done()
    },
  })
  Object.defineProperties(output, {
    isTTY: { value: true },
    columns: { get: () => terminal.columns },
    rows: { get: () => terminal.rows },
  })

  const resize = () => {
    repaint = true
    output.emit('resize')
    schedule()
  }

  const close = () => {
    if (!active) return
    active = false
    if (timer !== undefined) clearTimeout(timer)
    process.off('exit', close)
    terminal.off('resize', resize)
    terminal.off('drain', flushOnDrain)
    if (!terminal.destroyed && !terminal.writableEnded) terminal.write(LEAVE_SCREEN)
  }

  terminal.on('resize', resize)
  process.once('exit', close)
  write(ENTER_SCREEN)
  return { stdout: output as unknown as NodeJS.WriteStream, close }
}
