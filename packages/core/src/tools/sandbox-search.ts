import type { TerminalBackend, TerminalExecResult } from './terminal-backend'

export const SEARCH_TIMEOUT_MS = 30_000
export const SEARCH_MAX_OUTPUT_BYTES = 2 * 1024 * 1024
// A Glob listing holds every visited path before the pattern is applied; the visit limit bounds it.
const GLOB_LIST_MAX_BYTES = 64 * 1024 * 1024
// How much of a line survives when not even one whole line fits.
const CUT_LINE_CHARS = 500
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
  /** Only for a directory root; the caller checks a single file itself. */
  fileFilter?: FileFilter
  ignoreDirNames: readonly string[]
  maxVisited: number
  maxDepth: number
  signal: AbortSignal
}

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export interface FileFilter {
  glob: string
  /** JavaScript and awk (ERE) forms of the same test on a root-relative path. */
  regex: string
  ere: string
  negated: boolean
  matches(relPath: string): boolean
}

/**
 * Grep's `glob` filter with ripgrep's meaning: a pattern without `/` matches a file name at any
 * depth, one with `/` is relative to the search root, and a leading `!` excludes.
 * Throws on a pattern that ripgrep rejects.
 */
export function compileFileFilter(glob: string): FileFilter {
  // A gitignore comment: ripgrep then filters nothing.
  if (glob.startsWith('#')) {
    return { glob, regex: '', ere: '.*', negated: false, matches: () => true }
  }
  let pattern = glob.endsWith('\\ ') ? glob : glob.trimEnd()
  const negated = pattern.startsWith('!')
  if (negated) pattern = pattern.slice(1)
  const rooted = pattern.startsWith('/')
  if (rooted) pattern = pattern.slice(1)
  const dirOnly = pattern.endsWith('/')
  // `name\/` is the same directory pattern, not a dangling escape.
  if (dirOnly) pattern = pattern.slice(0, pattern.endsWith('\\/') ? -2 : -1)
  if (!rooted && !pattern.includes('/') && pattern !== '**') pattern = `**/${pattern}`
  const tokens = parseGlob(pattern)
  // An excluded name also excludes everything below a directory of that name.
  const end = dirOnly ? (negated ? '/' : '/$') : negated ? '(/|$)' : '$'
  const render = (flavor: RegexFlavor) =>
    tokens.length === 1 && tokens[0]?.kind === 'prefix'
      ? `^.*${end}`
      : `^${renderTokens(tokens, flavor)}${end}`
  const regex = render('js')
  const compiled = new RegExp(regex)
  return {
    glob,
    regex,
    ere: render('ere'),
    negated,
    matches: (relPath) => compiled.test(relPath) !== negated,
  }
}

type RegexFlavor = 'js' | 'ere'

type GlobToken =
  | { kind: 'literal'; char: string }
  | { kind: 'any' | 'star' | 'prefix' | 'suffix' | 'middle' | 'empty' }
  | { kind: 'class'; negated: boolean; ranges: Array<[string, string]> }
  | { kind: 'alternates'; branches: GlobToken[][] }

/**
 * Follows the parser of ripgrep's globset crate, including how it reads `**` next to braces.
 * Compared with ripgrep 14.1.1; nested braces, which 15.0.0 added, are accepted here too.
 */
function parseGlob(pattern: string): GlobToken[] {
  const top: GlobToken[] = []
  const open: GlobToken[][][] = []
  let current = top
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern.charAt(i)
    if (ch === '\\') {
      if (i + 1 >= pattern.length) throw new Error('dangling \\')
      current.push({ kind: 'literal', char: pattern.charAt(++i) })
    } else if (ch === '?') {
      current.push({ kind: 'any' })
    } else if (ch === '[') {
      i = parseClass(pattern, i, current)
    } else if (ch === '{') {
      current = []
      open.push([current])
    } else if (ch === '}') {
      const branches = open.pop()
      if (branches === undefined) {
        current.push({ kind: 'empty' })
        continue
      }
      current = open.at(-1)?.at(-1) ?? top
      current.push({ kind: 'alternates', branches })
    } else if (ch === ',' && open.length > 0) {
      current = []
      open.at(-1)?.push(current)
    } else if (ch !== '*') {
      current.push({ kind: 'literal', char: ch })
    } else if (pattern[i + 1] !== '*') {
      current.push({ kind: 'star' })
    } else {
      const prev = pattern[i - 1]
      const next = pattern[i + 2]
      const inBrace = open.length > 0
      const stars = () => current.push({ kind: 'star' }, { kind: 'star' })
      i++
      if (current.length === 0) {
        if (next === undefined || next === '/') {
          current.push({ kind: 'prefix' })
          if (next === '/') i++
        } else {
          stars()
        }
        continue
      }
      const starts = prev === '/' || (inBrace && (prev === ',' || prev === '{'))
      const ends = next === undefined || (inBrace && (next === ',' || next === '}'))
      if (!starts || !(ends || next === '/')) {
        stars()
        continue
      }
      if (next === '/') i++
      // The token before `**` (normally the `/`) becomes part of the recursive match.
      const before = current.pop()?.kind
      const kind = before === 'prefix' || before === 'suffix' ? before : ends ? 'suffix' : 'middle'
      current.push({ kind })
    }
  }
  if (open.length > 0) throw new Error('unclosed alternate group')
  return top
}

/** `[...]` has no escapes; `]` first and `-` first or last are literal. Returns the index of `]`. */
function parseClass(pattern: string, open: number, out: GlobToken[]): number {
  let i = open + 1
  const negated = pattern[i] === '!' || pattern[i] === '^'
  if (negated) i++
  const ranges: Array<[string, string]> = []
  let first = true
  let inRange = false
  for (; i < pattern.length; i++, first = false) {
    const ch = pattern.charAt(i)
    if (ch === ']' && !first) {
      if (inRange) ranges.push(['-', '-'])
      out.push({ kind: 'class', negated, ranges })
      return i
    }
    if (ch === '-' && !first && !inRange) {
      inRange = true
      continue
    }
    const last = ranges[ranges.length - 1]
    if (inRange && last !== undefined) {
      if (ch < last[0]) throw new Error('invalid range')
      last[1] = ch
    } else {
      ranges.push([ch, ch])
    }
    inRange = false
  }
  throw new Error('unclosed character class')
}

function renderTokens(tokens: GlobToken[], flavor: RegexFlavor): string {
  // A run of stars is one star; rendered one by one they backtrack exponentially.
  return tokens
    .filter((token, i) => token.kind !== 'star' || tokens[i - 1]?.kind !== 'star')
    .map((token) => renderToken(token, flavor))
    .join('')
}

function renderToken(token: GlobToken, flavor: RegexFlavor): string {
  switch (token.kind) {
    case 'literal':
      return '.^$()|{+*?[\\'.includes(token.char) ? `\\${token.char}` : token.char
    case 'any':
      return '[^/]'
    case 'star':
      return '[^/]*'
    case 'prefix':
      return '(.*/)?'
    case 'suffix':
      return '/.*'
    case 'middle':
      return '/(.*/)?'
    case 'empty':
      return ''
    case 'class':
      return renderClass(token.negated, token.ranges, flavor)
    case 'alternates': {
      const parts = token.branches
        .map((branch) => renderTokens(branch, flavor))
        .filter((part) => part !== '')
      return parts.length > 0 ? `(${parts.join('|')})` : ''
    }
  }
}

function renderClass(
  negated: boolean,
  ranges: Array<[string, string]>,
  flavor: RegexFlavor,
): string {
  const escape = (ch: string) =>
    (flavor === 'js' ? '\\]-^'.includes(ch) : ch === '\\') ? `\\${ch}` : ch
  const render = ([from, to]: [string, string]) =>
    from === to ? escape(from) : `${escape(from)}-${escape(to)}`
  let body = ranges
  if (flavor === 'ere') {
    // ERE takes these literally only by position: `]` first, `^` not first, `-` last, and
    // `[` not before `:`, `.` or `=`.
    const order: Record<string, number> = { ']': 0, '[': 2, '^': 3, '-': 4 }
    const rank = ([from, to]: [string, string]) => (from === to ? (order[from] ?? 1) : 1)
    body = [...ranges].sort((a, b) => rank(a) - rank(b))
    const only = body.map(([from, to]) => (from === to ? from : '')).join('')
    if (!negated && /^\^+$/.test(only)) return '\\^'
    if (!negated && body[0]?.[0] === '^') body.reverse()
  }
  return `[${negated ? '^' : ''}${body.map(render).join('')}]`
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
  const filter = opts.fileFilter
  // The user's glob comes first: rg gives later globs priority, and the ignore rules must win.
  const rg = (globs: string, target: string) =>
    `rg --no-heading --with-filename --line-number --color=never --no-config ${globs} -- ${pattern} ${target} | head -c ${HEAD_BYTES}
    exit \${PIPESTATUS[0]}`
  const userGlob = filter !== undefined ? `--glob ${shQuote(filter.glob)} ` : ''
  // The file list is filtered before grep, so the output limit only counts wanted files.
  const keep =
    filter === undefined
      ? ''
      : ` | RC_ROOT=${root} RC_RE=${shQuote(filter.ere)} RC_NEG=${filter.negated ? 1 : 0} awk 'BEGIN { re = ENVIRON["RC_RE"]; skip = length(ENVIRON["RC_ROOT"]) + 2; negated = (ENVIRON["RC_NEG"] == "1") } { if ((substr($0, skip) ~ re) != negated) print }'`
  // rg matches globs against its working directory, so it runs inside the search root.
  return `cd ${cwd} || exit 1
if command -v rg >/dev/null 2>&1; then
  if [ -d ${root} ]; then
    cd ${root} || exit 1
    ${rg(userGlob + rgIgnore, './')}
  fi
  ${rg(rgIgnore, root)}
fi
printf '' | grep -E -- ${pattern}
[ $? -le 1 ] || exit 2
${depthCheck}
{ ${files}; } | awk 'NR > ${opts.maxVisited} { print "${VISITED_MARKER}" > "/dev/stderr"; exit } { print }'${keep} | tr '\\n' '\\0' | xargs -0 grep -n -H -E -I -- ${pattern} 2>/dev/null | head -c ${HEAD_BYTES}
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
  kind: SandboxSearchOpts['kind'],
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
  const maxBytes = kind === 'grep' ? SEARCH_MAX_OUTPUT_BYTES : GLOB_LIST_MAX_BYTES
  // A timeout with nothing to show is a failure, not an empty result.
  const timedOut = result.exitCode === 124 && stdout.trim() !== ''
  const overflowed = Buffer.byteLength(stdout) > maxBytes
  if (timedOut) notices.push(timeoutNotice(SEARCH_TIMEOUT_MS))
  if (overflowed) notices.push(outputLimitNotice(maxBytes))
  const cut = timedOut || overflowed
  if (!cut && result.exitCode !== 0 && result.exitCode !== 1) {
    // Only rg can fail after printing matches; a glob listing fails as a whole.
    if (kind === 'glob' || !stdout.trim()) {
      return { error: stderr || stdout.trim() || 'docker search failed' }
    }
    // Keep every line: the backend has already dropped the final newline, so trimming would lose one.
    notices.push(ripgrepErrorNotice(stderr, result.exitCode))
  } else if (!cut && result.exitCode === 1 && stderr && !stdout.trim()) {
    return { error: stderr }
  }
  // Drop the line that was still being written.
  if (cut) stdout = wholeLines(stdout, maxBytes, kind === 'grep')
  return { lines: stdout.split('\n').filter((line) => line !== ''), notices, limits }
}

export function outputLimitNotice(maxBytes: number): string {
  return `search incomplete: the search printed more than ${maxBytes / (1024 * 1024)} MB, so only the first part is shown. Narrow the search with a more specific pattern, path or glob.`
}

export function ripgrepErrorNotice(stderr: string, status: number | null): string {
  const first = stderr.trim().split('\n')[0]?.slice(0, 200)
  const reason = first || (status === null ? 'ended by a signal' : `exit status ${status}`)
  return `search incomplete: ripgrep reported an error (${reason}), so some matches may be missing. Narrow the search with path.`
}

export function timeoutNotice(timeoutMs: number): string {
  return `search incomplete: the search timed out after ${timeoutMs / 1000}s, so these are partial results. Narrow the search with path or glob.`
}

/**
 * The complete lines within maxBytes. With keepPartialHit, a `file:line:` match too long to
 * complete is kept clipped when it is all there is.
 */
export function wholeLines(text: string, maxBytes: number, keepPartialHit: boolean): string {
  const cut = Buffer.from(text).subarray(0, maxBytes).toString('utf8')
  const end = cut.lastIndexOf('\n')
  if (end >= 0) return cut.slice(0, end + 1)
  if (!keepPartialHit || !/^.+?:\d+:/.test(cut)) return ''
  return `${cut.slice(0, CUT_LINE_CHARS)} [line cut]\n`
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
