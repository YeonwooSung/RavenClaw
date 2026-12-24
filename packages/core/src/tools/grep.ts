import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { Tool, ToolContext } from '../types'
import {
  DEFAULT_IGNORE_DIR_NAMES,
  IN_MESSAGE_CAP,
  WALK_MAX_BYTES,
  WALK_MAX_DEPTH,
  WALK_MAX_FILES,
  WALK_MAX_VISITED,
  capInMessage,
  matchGlob,
  posixRel,
  searchOutput,
  walkFiles,
  walkLimitNotices,
  type SearchOptions,
} from './glob'
import { parseWithSchema } from './parse'
import {
  OUTPUT_LIMIT_NOTICE,
  SEARCH_MAX_OUTPUT_BYTES,
  SEARCH_TIMEOUT_MS,
  execSandboxSearch,
  isAbortError,
  readSandboxResult,
  timeoutNotice,
  wholeLines,
} from './sandbox-search'
import type { TerminalBackend } from './terminal-backend'
import { assertInsideWorkspace } from './workspace-fs'

export interface GrepInput {
  pattern: string
  path?: string
  glob?: string
  include?: string
}

const inputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['pattern'],
  properties: {
    pattern: { type: 'string', minLength: 1 },
    path: { type: 'string', minLength: 1 },
    glob: { type: 'string', minLength: 1 },
    include: { type: 'string', minLength: 1 },
  },
}

export interface GrepOptions extends SearchOptions {
  rgTimeoutMs?: number
}

const NO_MATCHES = 'No matches.'
const HIT_FILES_NOTICE = `results truncated: showing the first ${WALK_MAX_FILES} files with matches. Narrow the search with a more specific pattern, path or glob.`

let ripgrepCached: { path: string | undefined; found: boolean } | undefined

export function isolatedSpawnEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  return env
}

export function createGrepTool(
  backend?: TerminalBackend,
  options: GrepOptions = {},
): Tool<GrepInput, string> {
  const maxVisited = options.maxVisited ?? WALK_MAX_VISITED
  const rgTimeoutMs = options.rgTimeoutMs ?? SEARCH_TIMEOUT_MS
  return {
    name: 'Grep',
    description:
      'Search file contents for a regular expression. Optional path is a file or directory (defaults to the turn cwd). Optional glob or include filters file names. Uses ripgrep when available, otherwise a bounded walk (depth 20, 50000 files, 10 MB read). Returns matches from up to 200 files; the result says when it was cut. Ignores node_modules, .git, dist, build, .next, coverage, vendor, and target. In-message output is capped at 20000 characters and is never disk-persisted.',
    inputSchema,
    parse(input: unknown) {
      return parseWithSchema<GrepInput>(inputSchema, input)
    },
    isConcurrencySafe() {
      return true
    },
    isReadOnly() {
      return true
    },
    async checkPermissions() {
      return { behavior: 'allow', reason: 'mode' }
    },
    async execute(input: GrepInput, ctx: ToolContext) {
      if (ctx.signal.aborted) throw abortError()
      const cwd = ctx.turn.cwd
      const searchRoot = resolve(cwd, input.path ?? '.')
      try {
        assertInsideWorkspace(cwd, searchRoot)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return `Grep failed: ${message}`
      }
      const fileFilter = input.glob ?? input.include
      if (!existsSync(searchRoot)) {
        return `Grep failed: path does not exist: ${input.path}`
      }
      if (backend?.kind === 'docker') {
        return grepByDocker(backend, input, ctx, searchRoot, cwd, fileFilter, maxVisited)
      }
      const rg = await tryRipgrep(input.pattern, searchRoot, cwd, fileFilter, ctx.signal, rgTimeoutMs)
      if (rg !== undefined) return rg
      return grepByWalk(input.pattern, searchRoot, cwd, fileFilter, ctx.signal, maxVisited)
    },
  }
}

export const grepTool: Tool<GrepInput, string> = createGrepTool()

async function grepByDocker(
  backend: TerminalBackend,
  input: GrepInput,
  ctx: ToolContext,
  searchRoot: string,
  cwd: string,
  fileFilter: string | undefined,
  maxVisited: number,
): Promise<string> {
  try {
    const result = await execSandboxSearch(backend, {
      kind: 'grep',
      cwd,
      searchRoot,
      pattern: input.pattern,
      fileFilter,
      ignoreDirNames: DEFAULT_IGNORE_DIR_NAMES,
      maxVisited,
      maxDepth: WALK_MAX_DEPTH,
      signal: ctx.signal,
    })
    if (ctx.signal.aborted) throw abortError()
    const found = readSandboxResult(result)
    if ('error' in found) return capInMessage(`Grep failed: ${found.error}`)
    const keep =
      fileFilter === undefined
        ? undefined
        : (file: string) => {
            const abs = isAbsolute(file) ? file : resolve(cwd, file)
            return matchGlob(fileFilter, posixRel(searchRoot, abs))
          }
    return hitOutput(found.lines, cwd, [...found.notices, ...walkLimitNotices(found.limits, maxVisited)], keep)
  } catch (error) {
    if (isAbortError(error) || ctx.signal.aborted) throw abortError()
    const message = error instanceof Error ? error.message : String(error)
    return `Grep failed: ${message}`
  }
}

async function tryRipgrep(
  pattern: string,
  searchRoot: string,
  cwd: string,
  fileFilter: string | undefined,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string | undefined> {
  if (!hasRipgrep()) return undefined
  const args = [
    '--no-heading',
    '--with-filename',
    '--line-number',
    '--color=never',
    '--no-config',
  ]
  for (const dir of DEFAULT_IGNORE_DIR_NAMES) {
    args.push('--glob', `!${dir}`)
    args.push('--glob', `!${dir}/**`)
  }
  if (fileFilter !== undefined) args.push('--glob', fileFilter)
  args.push('--', pattern, searchRoot)

  const result = await runRipgrep(args, cwd, signal, timeoutMs)
  if (result === undefined) return undefined
  if (result.cut === undefined && result.status === 2) {
    const err = result.stderr.trim()
    return capInMessage(`Grep failed: ${err || 'ripgrep error'}`)
  }
  if (result.cut === 'timeout' && result.stdout === '') {
    return `Grep failed: the search timed out after ${timeoutMs / 1000}s with no results. Narrow the search with path or glob.`
  }
  const stdout =
    result.cut === undefined ? result.stdout : wholeLines(result.stdout, SEARCH_MAX_OUTPUT_BYTES)
  const notices =
    result.cut === 'output'
      ? [OUTPUT_LIMIT_NOTICE]
      : result.cut === 'timeout'
        ? [timeoutNotice(timeoutMs)]
        : []
  return hitOutput(stdout.split('\n').filter((line) => line !== ''), cwd, notices)
}

interface RipgrepRun {
  stdout: string
  stderr: string
  status: number | null
  /** Set when rg was stopped early and stdout holds only part of the results. */
  cut?: 'output' | 'timeout'
}

/** Resolves undefined when rg cannot be started. Partial output survives a stop. */
function runRipgrep(
  args: string[],
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<RipgrepRun | undefined> {
  return new Promise((done, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }
    const child = spawn('rg', args, {
      cwd,
      env: isolatedSpawnEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    let bytes = 0
    let stderr = ''
    let settled = false

    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const finish = (status: number | null, cut?: RipgrepRun['cut']) => {
      settle(() => {
        const stdout = Buffer.concat(chunks).toString('utf8')
        done({ stdout, stderr, status, ...(cut !== undefined ? { cut } : {}) })
      })
    }
    const kill = () => {
      child.kill('SIGKILL')
      // A grandchild can keep the pipes open; do not wait for them.
      child.stdout?.destroy()
      child.stderr?.destroy()
    }
    const stop = (cut: NonNullable<RipgrepRun['cut']>) => {
      kill()
      finish(null, cut)
    }
    const onAbort = () => {
      kill()
      settle(() => reject(abortError()))
    }
    const timer = setTimeout(() => stop('timeout'), timeoutMs)
    signal.addEventListener('abort', onAbort)

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      chunks.push(chunk)
      bytes += chunk.byteLength
      if (bytes > SEARCH_MAX_OUTPUT_BYTES) stop('output')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < IN_MESSAGE_CAP) stderr += chunk.toString('utf8')
    })
    child.on('error', () => settle(() => done(undefined)))
    child.on('close', (status) => finish(status))
  })
}

async function grepByWalk(
  pattern: string,
  searchRoot: string,
  cwd: string,
  fileFilter: string | undefined,
  signal: AbortSignal,
  maxVisited: number,
): Promise<string> {
  let regex: RegExp
  try {
    regex = new RegExp(pattern)
  } catch {
    return `Grep failed: invalid regular expression: ${pattern}`
  }

  const hits: string[] = []
  let scanned = 0
  let filesWithHits = 0
  let hitsCapped = false
  let bytesCapped = false

  const limits = await walkFiles(searchRoot, cwd, { signal, maxVisited }, (file) => {
    if (fileFilter !== undefined && !matchGlob(fileFilter, file.relToRoot)) return true

    const remaining = WALK_MAX_BYTES - scanned
    if (remaining <= 0) {
      bytesCapped = true
      return false
    }

    let text: string
    try {
      const buf = readFileSync(file.absPath)
      if (buf.byteLength > remaining) bytesCapped = true
      const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf
      scanned += slice.byteLength
      if (containsNul(slice.subarray(0, Math.min(8192, slice.byteLength)))) return true
      text = slice.toString('utf8')
    } catch {
      return true
    }

    const lines = text.split(/\r?\n/)
    const found: string[] = []
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (line === undefined) continue
      regex.lastIndex = 0
      if (!regex.test(line)) continue
      found.push(`${file.relToCwd}:${i + 1}:${line}`)
    }
    if (found.length === 0) return true
    if (filesWithHits >= WALK_MAX_FILES) {
      hitsCapped = true
      return false
    }
    filesWithHits += 1
    for (const hit of found) hits.push(hit)
    return true
  })

  const notices = walkLimitNotices(limits, maxVisited)
  if (bytesCapped) {
    notices.push(
      `search incomplete: stopped after reading ${WALK_MAX_BYTES / (1024 * 1024)} MB. Narrow the search with path or glob.`,
    )
  }
  if (hitsCapped) notices.unshift(HIT_FILES_NOTICE)
  return searchOutput(hits, NO_MATCHES, notices)
}

function hitOutput(
  lines: string[],
  cwd: string,
  notices: string[],
  keep?: (file: string) => boolean,
): string {
  const seenFiles = new Set<string>()
  const out: string[] = []
  let capped = false
  for (const raw of lines) {
    const formatted = relativizeHit(raw, cwd)
    const file = hitFile(formatted)
    if (keep !== undefined && (file === undefined || !keep(file))) continue
    if (file !== undefined && !seenFiles.has(file)) {
      if (seenFiles.size >= WALK_MAX_FILES) {
        capped = true
        continue
      }
      seenFiles.add(file)
    }
    out.push(formatted)
  }
  return searchOutput(out, NO_MATCHES, capped ? [HIT_FILES_NOTICE, ...notices] : notices)
}

function relativizeHit(line: string, cwd: string): string {
  const match = /^(.+?):(\d+):(.*)$/.exec(line)
  if (!match) return line
  const file = match[1]
  const lineNo = match[2]
  const text = match[3]
  if (file === undefined || lineNo === undefined || text === undefined) return line
  const rel = isAbsolute(file) ? posixRel(cwd, file) : file.replace(/\\/g, '/')
  return `${rel}:${lineNo}:${text}`
}

function hitFile(line: string): string | undefined {
  const idx = line.indexOf(':')
  if (idx <= 0) return undefined
  return line.slice(0, idx)
}

function hasRipgrep(): boolean {
  const path = process.env.PATH
  if (ripgrepCached !== undefined && ripgrepCached.path === path) return ripgrepCached.found
  let found = false
  try {
    const result = spawnSync('rg', ['--version'], {
      encoding: 'utf8',
      timeout: 3000,
      env: isolatedSpawnEnv(),
    })
    found = result.status === 0
  } catch {
    found = false
  }
  ripgrepCached = { path, found }
  return found
}

function containsNul(buf: Uint8Array): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' })
}
