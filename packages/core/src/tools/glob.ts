import { existsSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Tool, ToolContext } from '../types'
import { parseWithSchema } from './parse'
import { execSandboxSearch, isAbortError, readSandboxResult } from './sandbox-search'
import type { TerminalBackend } from './terminal-backend'
import { assertInsideWorkspace } from './workspace-fs'

export const DEFAULT_IGNORE_DIR_NAMES = [
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'coverage',
  'vendor',
  'target',
] as const

/** Result limit: matching files for Glob, files with matches for Grep. ReadSubtree also uses it. */
export const WALK_MAX_FILES = 200
/** How many files a Glob or Grep search may visit while looking for results. */
export const WALK_MAX_VISITED = 50_000
export const WALK_MAX_DEPTH = 20
export const WALK_MAX_BYTES = 10 * 1024 * 1024
export const IN_MESSAGE_CAP = 20_000

const IGNORE_DIR_SET = new Set<string>(DEFAULT_IGNORE_DIR_NAMES)
const TRUNCATION_SUFFIX =
  '\n... [truncated: output exceeds 20000 characters; narrow the search with a more specific pattern or path]'
// Entries between event-loop turns, so a pending abort can be delivered during a walk.
const WALK_YIELD_EVERY = 500

export interface GlobInput {
  pattern: string
  path?: string
}

export interface WalkFile {
  absPath: string
  relToCwd: string
  relToRoot: string
  size: number
}

export type WalkEntry = Omit<WalkFile, 'size'>

export interface WalkLimits {
  visitCapped: boolean
  depthCapped: boolean
}

export interface SearchOptions {
  maxVisited?: number
}

const inputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['pattern'],
  properties: {
    pattern: { type: 'string', minLength: 1 },
    path: { type: 'string', minLength: 1 },
  },
}

export function isIgnoredDirName(name: string): boolean {
  return IGNORE_DIR_SET.has(name)
}

export function posixRel(from: string, to: string): string {
  const rel = relative(from, to)
  if (rel === '') return '.'
  return rel.split(sep).join('/')
}

export function matchGlob(pattern: string, relPath: string): boolean {
  return globMatcher(pattern)(relPath)
}

function globMatcher(pattern: string): (relPath: string) => boolean {
  const regex = globToRegExp(pattern.replace(/\\/g, '/'))
  return (relPath) => regex.test(relPath.replace(/\\/g, '/'))
}

export function capInMessage(text: string, cap = IN_MESSAGE_CAP): string {
  if (text.length <= cap) return text
  const keep = Math.max(0, cap - TRUNCATION_SUFFIX.length)
  return text.slice(0, keep) + TRUNCATION_SUFFIX
}

/** Result text for a search. Notices stay whole when the body has to be cut. */
export function searchOutput(lines: string[], emptyText: string, notices: string[]): string {
  const tail = notices.map((notice) => `\n[${notice}]`).join('')
  // A search that was cut short cannot say that nothing exists.
  const empty = notices.length > 0 ? emptyText.replace(/\.$/, ' in the searched part.') : emptyText
  const body = lines.length > 0 ? lines.join('\n') : empty
  return capInMessage(body, IN_MESSAGE_CAP - tail.length) + tail
}

export function walkLimitNotices(limits: WalkLimits, maxVisited: number): string[] {
  const notices: string[] = []
  if (limits.visitCapped) {
    notices.push(
      `search incomplete: stopped after visiting ${maxVisited} files. Set path to a subdirectory to narrow the search.`,
    )
  }
  if (limits.depthCapped) {
    notices.push(
      `search incomplete: directories deeper than ${WALK_MAX_DEPTH} levels were not searched. Set path to a deeper directory.`,
    )
  }
  return notices
}

/**
 * Visit files under searchRoot in name order until onFile returns false or a limit is hit.
 * Throws AbortError when the signal is aborted.
 */
export async function walkFiles(
  searchRoot: string,
  cwd: string,
  opts: { signal: AbortSignal; maxVisited: number },
  onFile: (file: WalkEntry) => boolean,
): Promise<WalkLimits> {
  const limits: WalkLimits = { visitCapped: false, depthCapped: false }
  let rootStat
  try {
    rootStat = statSync(searchRoot)
  } catch {
    return limits
  }

  if (rootStat.isFile()) {
    onFile({
      absPath: searchRoot,
      relToCwd: posixRel(cwd, searchRoot),
      relToRoot: posixBase(searchRoot),
    })
    return limits
  }

  if (!rootStat.isDirectory()) return limits

  const rootFromCwd = posixRel(cwd, searchRoot)
  const cwdPrefix = rootFromCwd === '.' ? '' : `${rootFromCwd}/`
  let visited = 0
  let entriesSeen = 0
  let stopped = false

  async function visit(dir: string, prefix: string, depth: number): Promise<void> {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const ent of entries) {
      if (stopped) return
      if (++entriesSeen % WALK_YIELD_EVERY === 0) {
        await new Promise<void>((done) => setImmediate(done))
      }
      if (opts.signal.aborted) throw abortError()
      const relToRoot = `${prefix}${ent.name}`
      if (ent.isDirectory()) {
        if (isIgnoredDirName(ent.name)) continue
        if (depth >= WALK_MAX_DEPTH) {
          limits.depthCapped = true
          continue
        }
        await visit(join(dir, ent.name), `${relToRoot}/`, depth + 1)
        continue
      }
      if (!ent.isFile()) continue
      if (visited >= opts.maxVisited) {
        limits.visitCapped = true
        stopped = true
        return
      }
      visited += 1
      const keepGoing = onFile({
        absPath: join(dir, ent.name),
        relToCwd: `${cwdPrefix}${relToRoot}`,
        relToRoot,
      })
      if (!keepGoing) stopped = true
    }
  }

  await visit(searchRoot, '', 0)
  return limits
}

export function createGlobTool(
  backend?: TerminalBackend,
  options: SearchOptions = {},
): Tool<GlobInput, string> {
  const maxVisited = options.maxVisited ?? WALK_MAX_VISITED
  return {
    name: 'Glob',
    description:
      'Find files matching a glob pattern. Supports *, **, and ?. Optional path is the search root (defaults to the turn cwd). Results are cwd-relative. Ignores node_modules, .git, dist, build, .next, coverage, vendor, and target. Returns up to 200 matching files after visiting at most 50000, to depth 20 and 20000 characters; the result says when it was cut.',
    inputSchema,
    parse(input: unknown) {
      return parseWithSchema<GlobInput>(inputSchema, input)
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
    async execute(input: GlobInput, ctx: ToolContext) {
      if (ctx.signal.aborted) throw abortError()
      const cwd = ctx.turn.cwd
      const searchRoot = resolve(cwd, input.path ?? '.')
      try {
        assertInsideWorkspace(cwd, searchRoot)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return `Glob failed: ${message}`
      }
      if (!existsSync(searchRoot)) {
        return `Glob failed: path does not exist: ${input.path}`
      }
      if (backend?.kind === 'docker') {
        return globByDocker(backend, input, ctx, searchRoot, cwd, maxVisited)
      }
      const matcher = globMatcher(input.pattern)
      const matches: string[] = []
      let matchCapped = false
      const limits = await walkFiles(searchRoot, cwd, { signal: ctx.signal, maxVisited }, (file) => {
        if (!matcher(file.relToRoot)) return true
        if (matches.length >= WALK_MAX_FILES) {
          matchCapped = true
          return false
        }
        matches.push(file.relToCwd)
        return true
      })
      return globOutput(matches, matchCapped, walkLimitNotices(limits, maxVisited))
    },
  }
}

export const globTool: Tool<GlobInput, string> = createGlobTool()

function globOutput(matches: string[], matchCapped: boolean, notices: string[]): string {
  const all = matchCapped
    ? [
        `results truncated: showing the first ${WALK_MAX_FILES} matching files. Narrow the search with a more specific pattern or path.`,
        ...notices,
      ]
    : notices
  return searchOutput(matches.sort(), 'No files matched.', all)
}

async function globByDocker(
  backend: TerminalBackend,
  input: GlobInput,
  ctx: ToolContext,
  searchRoot: string,
  cwd: string,
  maxVisited: number,
): Promise<string> {
  try {
    const result = await execSandboxSearch(backend, {
      kind: 'glob',
      cwd,
      searchRoot,
      pattern: input.pattern,
      ignoreDirNames: DEFAULT_IGNORE_DIR_NAMES,
      maxVisited,
      maxDepth: WALK_MAX_DEPTH,
      signal: ctx.signal,
    })
    if (ctx.signal.aborted) throw abortError()
    const found = readSandboxResult(result, 'glob')
    if ('error' in found) return capInMessage(`Glob failed: ${found.error}`)
    // find prints one line per visited file, so the visit limit is counted here.
    if (found.lines.length > maxVisited) {
      found.lines.length = maxVisited
      found.limits.visitCapped = true
    }
    const matcher = globMatcher(input.pattern)
    const matches: string[] = []
    for (const raw of found.lines) {
      const relToRoot = !isAbsolute(raw)
        ? raw.replace(/\\/g, '/')
        : raw === searchRoot
          ? posixBase(raw)
          : posixRel(searchRoot, raw)
      if (!matcher(relToRoot)) continue
      matches.push(isAbsolute(raw) ? posixRel(cwd, raw) : relToRoot)
    }
    matches.sort()
    const matchCapped = matches.length > WALK_MAX_FILES
    return globOutput(matches.slice(0, WALK_MAX_FILES), matchCapped, [
      ...found.notices,
      ...walkLimitNotices(found.limits, maxVisited),
    ])
  } catch (error) {
    if (isAbortError(error) || ctx.signal.aborted) throw abortError()
    const message = error instanceof Error ? error.message : String(error)
    return `Glob failed: ${message}`
  }
}

function globToRegExp(pattern: string): RegExp {
  let out = '^'
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 3
          continue
        }
        out += '.*'
        i += 2
        continue
      }
      out += '[^/]*'
      i += 1
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      i += 1
      continue
    }
    if (ch !== undefined && '.[+^${}()|\\]'.includes(ch)) {
      out += `\\${ch}`
      i += 1
      continue
    }
    if (ch !== undefined) out += ch
    i += 1
  }
  out += '$'
  return new RegExp(out)
}

function posixBase(absPath: string): string {
  const parts = absPath.split(sep)
  return parts[parts.length - 1] ?? absPath
}

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' })
}
