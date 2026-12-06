import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import type { TaskSnapshot } from '@ravenclaw/core'
import { displayText } from './terminal-layout'
import { formatToolRow, type TranscriptRow } from './transcript'

const OUTPUT_BYTES = 24_000

export type ShellLog = {
  id: string
  label: string
  output: string
  path?: string
}

export function shellLogs(rows: readonly TranscriptRow[], tasks: readonly TaskSnapshot[], busy: boolean): ShellLog[] {
  const entries: ShellLog[] = []
  const backgroundIds = new Set(tasks.map((task) => task.id))
  let liveTurn = busy
  for (let index = rows.length - 1; index >= 0 && entries.length < 12; index--) {
    const row = rows[index]
    if (row?.kind === 'user') liveTurn = false
    if (row?.kind !== 'tool' || row.name !== 'Bash') continue
    const content = row.result?.content ?? row.progress ?? ''
    const backgroundId = /^started background task (\S+)\noutput: /.exec(content)?.[1]
    if (backgroundId && backgroundIds.has(backgroundId)) continue
    const exit = row.result && Array.from(content.matchAll(/^exit_code=(\d+)$/gm)).at(-1)?.[1]
    const status = exit !== undefined ? `exit ${exit}` : row.result
      ? (row.result.ok ? 'completed' : 'failed')
      : liveTurn ? 'running' : 'waiting or interrupted'
    const command = formatToolRow(row.name, row.input).slice('Bash '.length)
    entries.push({ id: row.id, label: displayText(`${status} · ${command}`).replace(/\n/g, ' '), output: content.slice(-OUTPUT_BYTES) })
  }
  return [...entries.reverse(), ...tasks.map((task) => ({
    id: task.id,
    label: displayText(`${task.exitCode === undefined ? task.status : `exit ${task.exitCode}`} · ${task.description}`).replace(/\n/g, ' '),
    path: task.outputFile,
    output: '',
  }))]
}

export function readShellLog(path: string): string {
  try {
    const fd = openSync(path, 'r')
    try {
      const { size } = fstatSync(fd)
      const buffer = Buffer.alloc(Math.min(size, OUTPUT_BYTES))
      const bytes = readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length))
      return buffer.toString('utf8', 0, bytes)
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}
