import type { TerminalBackend, TerminalExecResult } from './terminal-backend'

export const SEARCH_TIMEOUT_MS = 30_000
export const SEARCH_MAX_OUTPUT_BYTES = 2 * 1024 * 1024
// Grep output is cut one byte past the limit so the host can tell that it was cut.
const HEAD_BYTES = SEARCH_MAX_OUTPUT_BYTES + 1
// stderr lines the script uses to report a limit it hit.
const VISITED_MARKER = '__RC_LIMIT__ visited'
const DEPTH_MARKER = '__RC_LIMIT__ depth'

export interface SandboxSearchOpts {
  kind: 'grep' | 'glob'
  cwd: string
  searchRoot: string
  pattern: string
  fileFilter?: string
  ignoreDirNames: readonly string[]
  maxVisited: number
  maxDepth: number
  signal: AbortSignal
}

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function buildSandboxSearchScript(opts: SandboxSearchOpts): string {
  const cwd = shQuote(opts.cwd)
  const root = shQuote(opts.searchRoot)
  const prune = `-type d \\( ${opts.ignoreDirNames.map((name) => `-name ${shQuote(name)}`).join(' -o ')} \\) -prune`
  // -mindepth 1 keeps an explicitly named root from being pruned by its own name.
  const depth = opts.maxDepth + 1
  const files = `if [ -f ${root} ]; then printf '%s\\n' ${root}; else find ${root} -mindepth 1 -maxdepth ${depth} \\( ${prune} \\) -o -type f -print 2>/dev/null; fi`
  // Only directories the walk would skip have this many slashes (`*` in -path also matches `/`).
  const tooDeep = `*${'/*'.repeat(opts.searchRoot.split('/').length - 1 + depth)}`
  const depthCheck = `if [ -n "$(find ${root} -mindepth 1 -maxdepth ${depth} \\( ${prune} \\) -o -type d -path '${tooDeep}' -print 2>/dev/null | head -n 1)" ]; then echo '${DEPTH_MARKER}' >&2; fi`
  if (opts.kind === 'glob') {
    // One extra line tells the host that the visit limit was passed.
    return `cd ${cwd} || exit 1
{ ${files}; } | head -n ${opts.maxVisited + 1}
${depthCheck}
exit 0
`
  }
  const pattern = shQuote(opts.pattern)
  const rgIgnore = opts.ignoreDirNames
    .flatMap((dir) => [`--glob ${shQuote(`!${dir}`)}`, `--glob ${shQuote(`!${dir}/**`)}`])
    .join(' ')
  const rgFilter = opts.fileFilter !== undefined ? `--glob ${shQuote(opts.fileFilter)}` : ''
  return `cd ${cwd} || exit 1
if command -v rg >/dev/null 2>&1; then
  rg --no-heading --with-filename --line-number --color=never --no-config ${rgIgnore} ${rgFilter} -- ${pattern} ${root} | head -c ${HEAD_BYTES}
  exit \${PIPESTATUS[0]}
fi
printf '' | grep -E -- ${pattern}
[ $? -le 1 ] || exit 2
${depthCheck}
{ ${files}; } | awk 'NR > ${opts.maxVisited} { print "${VISITED_MARKER}" > "/dev/stderr"; exit } { print }' | tr '\\n' '\\0' | xargs -0 grep -n -H -E -I -- ${pattern} 2>/dev/null | head -c ${HEAD_BYTES}
exit 0
`
}

export interface SandboxSearchFindings {
  lines: string[]
  notices: string[]
  limits: { visitCapped: boolean; depthCapped: boolean }
}

/** Turn an exec result into output lines and the limits that cut them, or an error. */
export function readSandboxResult(
  result: TerminalExecResult,
): SandboxSearchFindings | { error: string } {
  const limits = { visitCapped: false, depthCapped: false }
  const errors: string[] = []
  for (const line of (result.stderr ?? '').split('\n')) {
    if (line === VISITED_MARKER) limits.visitCapped = true
    else if (line === DEPTH_MARKER) limits.depthCapped = true
    else errors.push(line)
  }
  const stderr = errors.join('\n').trim()
  let stdout = result.stdout ?? ''
  const notices: string[] = []
  // A timeout with nothing to show is a failure, not an empty result.
  const timedOut = result.exitCode === 124 && stdout.trim() !== ''
  const overflowed = Buffer.byteLength(stdout) > SEARCH_MAX_OUTPUT_BYTES
  if (timedOut) notices.push(timeoutNotice(SEARCH_TIMEOUT_MS))
  if (overflowed) notices.push(OUTPUT_LIMIT_NOTICE)
  if (timedOut || overflowed) {
    // Drop the line that was still being written.
    stdout = wholeLines(stdout, SEARCH_MAX_OUTPUT_BYTES)
  } else if (result.exitCode !== 0 && result.exitCode !== 1) {
    return { error: stderr || stdout.trim() || 'docker search failed' }
  } else if (result.exitCode === 1 && stderr && !stdout.trim()) {
    return { error: stderr }
  }
  return { lines: stdout.split('\n').filter((line) => line !== ''), notices, limits }
}

export const OUTPUT_LIMIT_NOTICE =
  'search incomplete: the search printed more than 2 MB, so only the first part is shown. Narrow the search with a more specific pattern, path or glob.'

export function timeoutNotice(timeoutMs: number): string {
  return `search incomplete: the search timed out after ${timeoutMs / 1000}s, so these are partial results. Narrow the search with path or glob.`
}

export function wholeLines(text: string, maxBytes: number): string {
  const cut = Buffer.from(text).subarray(0, maxBytes).toString('utf8')
  return cut.slice(0, cut.lastIndexOf('\n') + 1)
}

export async function execSandboxSearch(
  backend: TerminalBackend,
  opts: SandboxSearchOpts,
): Promise<TerminalExecResult> {
  return backend.exec({
    command: buildSandboxSearchScript(opts),
    cwd: opts.cwd,
    timeoutMs: SEARCH_TIMEOUT_MS,
    signal: opts.signal,
  })
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}
