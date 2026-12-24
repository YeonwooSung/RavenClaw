import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, resolve } from 'node:path'
import type { Tool, ToolContext } from '../types'
import {
  DEFAULT_IGNORE_DIR_NAMES,
  IN_MESSAGE_CAP,
  WALK_MAX_BYTES,
  WALK_MAX_DEPTH,
  WALK_MAX_FILES,
  WALK_MAX_VISITED,
  capInMessage,
  posixRel,
  searchOutput,
  walkFiles,
  walkLimitNotices,
  type SearchOptions,
} from './glob'
import { parseWithSchema } from './parse'
import {
  SEARCH_MAX_OUTPUT_BYTES,
  SEARCH_TIMEOUT_MS,
  compileFileFilter,
  execSandboxSearch,
  isAbortError,
  outputLimitNotice,
  ripgrepErrorNotice,
  readSandboxResult,
  timeoutNotice,
  wholeLines,
  type FileFilter,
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

let ripgrepCached: { path: string | undefined; command: string | undefined } | undefined

export function isolatedSpawnEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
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
      'Search file contents for a regular expression. Optional path is a file or directory (defaults to the turn cwd). Optional glob or include filters files: without a slash it matches file names at any depth, with one it is relative to the search path. Uses ripgrep when available, otherwise a bounded walk (depth 20, 50000 files, 10 MB read). Returns matches from up to 200 files; the result says when it was cut. Ignores node_modules, .git, dist, build, .next, coverage, vendor, and target. In-message output is capped at 20000 characters and is never disk-persisted.',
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
      if (!existsSync(searchRoot)) {
        return `Grep failed: path does not exist: ${input.path}`
      }
      const glob = input.glob ?? input.include
      let fileFilter: FileFilter | undefined
      try {
        fileFilter = glob === undefined ? undefined : compileFileFilter(glob)
      } catch {
        return `Grep failed: invalid glob: ${glob}`
      }
      // A named file is checked here: rg does not apply globs to files given to it.
      if (fileFilter !== undefined && statSync(searchRoot).isFile()) {
        if (!fileFilter.matches(basename(searchRoot))) {
          return `No matches: the glob "${glob}" excludes ${posixRel(cwd, searchRoot)}, so it was not searched.`
        }
        fileFilter = undefined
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
  fileFilter: FileFilter | undefined,
  maxVisited: number,
): Promise<string> {
  try {
    const result = await execSandboxSearch(backend, {
      kind: 'grep',
      cwd,
      searchRoot,
      pattern: input.pattern,
      ...(fileFilter !== undefined ? { fileFilter } : {}),
      ignoreDirNames: DEFAULT_IGNORE_DIR_NAMES,
      maxVisited,
      maxDepth: WALK_MAX_DEPTH,
      signal: ctx.signal,
    })
    if (ctx.signal.aborted) throw abortError()
    const found = readSandboxResult(result, 'grep')
    if ('error' in found) return capInMessage(`Grep failed: ${found.error}`)
    const notices = [...found.notices, ...walkLimitNotices(found.limits, maxVisited)]
    return hitOutput(found.lines, cwd, searchRoot, notices)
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
  fileFilter: FileFilter | undefined,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string | undefined> {
  const command = ripgrepCommand()
  if (command === undefined) return undefined
  const args = [
    '--no-heading',
    '--with-filename',
    '--line-number',
    '--color=never',
    '--no-config',
  ]
  // The user's glob comes first: rg gives later globs priority, and the ignore rules must win.
  if (fileFilter !== undefined) args.push('--glob', fileFilter.glob)
  for (const dir of DEFAULT_IGNORE_DIR_NAMES) {
    args.push('--glob', `!${dir}`)
    args.push('--glob', `!${dir}/**`)
  }
  // rg matches globs against its working directory, so it runs inside the search root.
  const rootIsDir = statSync(searchRoot).isDirectory()
  args.push('--', pattern, rootIsDir ? './' : searchRoot)

  const result = await runRipgrep(command, args, rootIsDir ? searchRoot : cwd, signal, timeoutMs)
  if (result === undefined) return undefined
  if (result.cut === 'timeout' && result.stdout === '') {
    return `Grep failed: the search timed out after ${timeoutMs / 1000}s with no results. Narrow the search with path or glob.`
  }
  let { stdout } = result
  const notices: string[] = []
  if (result.cut !== undefined) {
    notices.push(
      result.cut === 'output'
        ? outputLimitNotice(SEARCH_MAX_OUTPUT_BYTES)
        : timeoutNotice(timeoutMs),
    )
    stdout = wholeLines(stdout, SEARCH_MAX_OUTPUT_BYTES, true)
  } else if (result.status !== 0 && result.status !== 1) {
    if (stdout === '') {
      const reason = result.status === null ? 'ended by a signal' : `exit status ${result.status}`
      return capInMessage(`Grep failed: ${result.stderr.trim() || `ripgrep: ${reason}`}`)
    }
    notices.push(ripgrepErrorNotice(result.stderr, result.status))
    stdout = wholeLines(stdout, SEARCH_MAX_OUTPUT_BYTES, true)
  }
  return hitOutput(stdout.split('\n').filter((line) => line !== ''), cwd, searchRoot, notices)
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
  command: string,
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
    const child = spawn(command, args, {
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
  fileFilter: FileFilter | undefined,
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
    if (fileFilter !== undefined && !fileFilter.matches(file.relToRoot)) return true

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
  searchRoot: string,
  notices: string[],
): string {
  const seenFiles = new Set<string>()
  const out: string[] = []
  let capped = false
  for (const raw of lines) {
    const formatted = relativizeHit(raw, cwd, searchRoot)
    const file = hitFile(formatted)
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

function relativizeHit(line: string, cwd: string, searchRoot: string): string {
  const match = /^(.+?):(\d+):(.*)$/.exec(line)
  if (!match) return line
  const file = match[1]
  const lineNo = match[2]
  const text = match[3]
  if (file === undefined || lineNo === undefined || text === undefined) return line
  // rg run inside the search root prints ./-relative paths.
  const abs = file.startsWith('./') ? resolve(searchRoot, file) : file
  const rel = isAbsolute(abs) ? posixRel(cwd, abs) : abs.replace(/\\/g, '/')
  return `${rel}:${lineNo}:${text}`
}

function hitFile(line: string): string | undefined {
  const idx = line.indexOf(':')
  if (idx <= 0) return undefined
  return line.slice(0, idx)
}

/**
 * Absolute path of a working rg. Bun 1.1.29 looks a program name up in the PATH it was started
 * with, and a relative path would be taken from the search root, so neither is given to spawn.
 */
function ripgrepCommand(): string | undefined {
  const path = process.env.PATH
  if (ripgrepCached !== undefined && ripgrepCached.path === path) return ripgrepCached.command
  let command: string | undefined
  try {
    const found = Bun.which('rg', { PATH: path ?? '' })
    const candidate = found === null ? undefined : resolve(found)
    const result = candidate === undefined ? undefined : spawnSync(candidate, ['--version'], {
      encoding: 'utf8',
      timeout: 3000,
      env: isolatedSpawnEnv(),
    })
    if (result?.status === 0) command = candidate
  } catch {
    command = undefined
  }
  ripgrepCached = { path, command }
  return command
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
