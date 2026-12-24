import type { McpServerConfig } from '@ravenclaw/core'
import type { McpChild } from './mcp'
import { signalProcessGroup } from './mcp-reaper'

/** Last output and `close` normally follow `exit` within a millisecond; a surviving child can hold the pipes open. */
const DRAIN_MS = 100
const POLL_MS = 20
const STDIN_CLOSE_WAIT_MS = 500
const STOP_WAIT_MS = 2_000
const STDERR_KEEP_BYTES = 8 * 1024
const MAX_QUOTE_CHARS = 500
const REDACTED = '[redacted]'

/** The message was built here from redacted parts, so it is not redacted again. */
export class McpServerGoneError extends Error {}

export interface McpProcess {
  /** Report a stdin failure: the server can no longer be reached. */
  inputFailed(error: Error): void
  /**
   * MCP stdio shutdown: close stdin, then SIGTERM, then SIGKILL, for the whole process tree.
   * `now` skips the wait between closing stdin and SIGTERM.
   */
  stop(opts?: { now?: boolean }): Promise<void>
}

/**
 * Watches one server process. `onGone` runs once, when the server exits, cannot be started, or
 * closes a pipe; whatever is left of its tree is then ended.
 * `ownsGroup` says the child was spawned here as the leader of its own process group.
 */
export function watchMcpProcess(
  server: McpServerConfig,
  child: McpChild,
  opts: {
    ownsGroup: boolean
    stopMs?: number
    onGone: (error: Error) => void
    /** Runs once, after the tree has ended or SIGKILL was sent. */
    onStopped?: () => void
  },
): McpProcess {
  const stopMs = opts.stopMs ?? STOP_WAIT_MS
  const group = opts.ownsGroup && child.pid !== undefined && child.pid > 0 ? child.pid : undefined
  const stderr = collectTail(STDERR_KEEP_BYTES)
  let exited = false
  let groupGone = group === undefined
  let gone = false
  let reason: string | undefined
  let drain: ReturnType<typeof setTimeout> | undefined
  let stopping: Promise<void> | undefined
  let hurry = false

  /** Once the group is empty its id may be reused, so it is never signalled again. */
  function signalGroup(signal: NodeJS.Signals | 0): boolean {
    if (groupGone || group === undefined) return false
    if (!signalProcessGroup(group, signal)) groupGone = true
    return !groupGone
  }

  function running(): boolean {
    if (signalGroup(0)) return true
    // Without exit events there is nothing to wait for.
    return !exited && child.on !== undefined && child.pid !== undefined
  }

  function signalTree(signal: NodeJS.Signals): void {
    if (signalGroup(signal) || exited) return
    try {
      child.kill?.(signal)
    } catch {
      // already gone
    }
  }

  async function waitUntilStopped(ms: number, cut?: () => boolean): Promise<void> {
    const deadline = Date.now() + ms
    while (running() && Date.now() < deadline && !cut?.()) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    }
  }

  async function stopTree(): Promise<void> {
    try {
      child.stdin?.end?.()
    } catch {
      // already closed
    }
    await waitUntilStopped(Math.min(STDIN_CLOSE_WAIT_MS, stopMs), () => hurry)
    signalTree('SIGTERM')
    await waitUntilStopped(stopMs)
    if (!running()) return
    signalTree('SIGKILL')
    await waitUntilStopped(stopMs)
  }

  function stop(stopOpts?: { now?: boolean }): Promise<void> {
    if (stopOpts?.now) hurry = true
    stopping ??= stopTree().finally(opts.onStopped)
    return stopping
  }

  function settle(): void {
    if (gone) return
    gone = true
    clearTimeout(drain)
    const quote = quoteForeignText(stderr.text(), server, 'end')
    const what = `MCP server "${server.name}" ${reason ?? 'closed its output'}`
    opts.onGone(new McpServerGoneError(quote === '' ? what : `${what}: ${quote}`))
    void stop({ now: true })
  }

  /** Settles after a short wait, so the last answers, stderr and the exit code are in. */
  function settleSoon(): void {
    if (!gone) drain ??= setTimeout(settle, DRAIN_MS)
  }

  child.on?.('exit', (code: unknown, signal: unknown) => {
    exited = true
    reason = typeof signal === 'string' ? `was ended by ${signal}` : `exited with code ${String(code)}`
    // The leader is reaped now: note at once whether its group is already empty.
    signalGroup(0)
    settleSoon()
  })
  child.on?.('close', () => (exited ? settle() : settleSoon()))
  // Listeners stay attached: an unhandled 'error' event would end the host process.
  child.on?.('error', (error: unknown) => {
    if (child.pid !== undefined || exited) return
    exited = true
    if (gone) return
    gone = true
    opts.onGone(error instanceof Error ? error : new Error('mcp spawn error'))
  })
  child.stdout?.on('end', settleSoon)
  child.stdout?.on('error', settleSoon)
  child.stderr?.on('data', (chunk) => stderr.push(chunk))
  child.stderr?.on('error', () => undefined)

  return {
    inputFailed(error) {
      reason ??= `closed its input (${error.message})`
      settleSoon()
    },
    stop,
  }
}

function collectTail(limit: number): { push(chunk: Buffer | string): void; text(): string } {
  let tail = Buffer.alloc(0)
  return {
    push(chunk) {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      // A copy, so the kept tail does not hold on to a large chunk.
      tail = Buffer.concat([tail, bytes.subarray(-limit)])
      if (tail.length > limit) tail = Buffer.from(tail.subarray(-limit))
    },
    text() {
      const text = tail.toString('utf8')
      if (tail.length < limit) return text
      // The first line may start inside a secret, and half a secret would not be recognised.
      const cut = text.indexOf('\n')
      return cut < 0 ? '' : text.slice(cut + 1)
    },
  }
}

/** Server-written text for an error: configured env and header values removed, one line, bounded. */
export function quoteForeignText(text: string, server: McpServerConfig, keep: 'start' | 'end'): string {
  const values = Object.values(server.env ?? {})
  for (const header of Object.values(server.headers ?? {})) {
    // "Bearer <token>": servers often repeat only the token.
    values.push(header, header.trim().split(/\s+/).slice(1).join(' '))
  }
  // A key with several lines is also matched line by line, because output may be cut or escaped.
  const parts = values.flatMap((value) => [value, ...value.split(/\r?\n/).filter((row) => row.length >= 8)])
  const secrets = [...new Set(parts.map((value) => value.trim()))]
    .filter((value) => value !== '')
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const clean = secrets.length === 0 ? text : text.replace(new RegExp(secrets.join('|'), 'g'), REDACTED)
  const line = clean
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\s\x00-\x1f\x7f]+/g, ' ')
    .trim()
  if (line.length <= MAX_QUOTE_CHARS) return line
  return keep === 'end' ? `…${line.slice(-MAX_QUOTE_CHARS)}` : `${line.slice(0, MAX_QUOTE_CHARS)}…`
}
