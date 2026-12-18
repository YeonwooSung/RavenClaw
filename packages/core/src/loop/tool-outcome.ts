// Normalize legacy tool strings and structured results at the execution boundary.
// Never inspect Bash stdout, which may contain arbitrary diagnostic text.
export type ToolOutcome = {
  changedFiles: string[]
  exitCode?: number
} & (
  | { ok: true; outcome: 'success' }
  | { ok: false; outcome: 'cancelled' | 'execution_error' }
)

function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined
  try {
    return Object.getOwnPropertyDescriptor(value, key)?.value
  } catch {
    // Custom tools can return proxies or accessors.
    return undefined
  }
}

function filePaths(name: string, input: unknown, output: unknown, failed: boolean): string[] {
  if (name === 'ApplyPatch') {
    const ops = field(input, 'operations')
    if (!Array.isArray(ops)) return []
    const partial = typeof output === 'string'
      ? /^ApplyPatch failed: applied (\d+) operations before failure\./.exec(output)
      : null
    const count = failed ? Number(partial?.[1] ?? 0) : ops.length
    return ops.slice(0, count).map(op => field(op, 'path')).filter((p): p is string => typeof p === 'string')
  }
  if (failed || !['Edit', 'Write', 'NotebookEdit'].includes(name)) return []
  const path = field(input, 'path')
  return typeof path === 'string' ? [path] : []
}

export function classifyToolOutcome(
  name: string,
  input: unknown,
  output: unknown,
  signal: AbortSignal,
): ToolOutcome {
  const code = name === 'Bash' ? field(output, 'exitCode') : undefined
  const failed = (typeof code === 'number' && code !== 0)
    || (typeof output === 'string' && output.startsWith(`${name} failed:`))
    || field(output, 'ok') === false
    || field(output, 'isError') === true
  const details = {
    changedFiles: filePaths(name, input, output, failed),
    ...(typeof code === 'number' ? { exitCode: code } : {}),
  }
  if (signal.aborted) return { ...details, ok: false, outcome: 'cancelled' }
  if (failed) return { ...details, ok: false, outcome: 'execution_error' }
  return { ...details, ok: true, outcome: 'success' }
}
