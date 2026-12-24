import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Tool, ToolContext } from '../types'
import { ravenclawHome } from '../home'
import { unusualForShell } from '../git-guard'
import { safeNames } from '../safe-text'
import { turnTrust } from '../trust'
import { enqueueAgentMail, formatBashMailboxNotice } from '../tasks/mailbox'
import { parseWithSchema } from './parse'
import { createLocalTerminalBackend, type TerminalBackend } from './terminal-backend'

export interface BashInput {
  command: string
  timeout?: number
  run_in_background?: boolean
}

export interface BashResult {
  content: string
  persistPath?: string
  exitCode: number
}

const DEFAULT_TIMEOUT_MS = 120_000
const PERSIST_LIMIT = 100_000
const PREVIEW_CHARS = 4_000

const inputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['command'],
  properties: {
    command: { type: 'string', minLength: 1 },
    timeout: { type: 'integer', minimum: 1 },
    run_in_background: { type: 'boolean' },
  },
}

const FILE_READERS = new Set(['cat', 'head', 'tail', 'wc', 'ls'])
const HARMLESS_COMMANDS = new Set(['echo', 'pwd', 'true', 'false', 'whoami', 'uname', 'which', 'type'])

/** `git branch` options that only list. Anything else, abbreviations included, falls back to the ask. */
const BRANCH_LIST_OPTIONS = new Set([
  '--list', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at',
  '--all', '--remotes', '--verbose', '--show-current', '--ignore-case', '--omit-empty',
  '--color', '--no-color', '--column', '--no-column', '--abbrev', '--no-abbrev',
])
/** These make git treat positional arguments as patterns instead of a branch to create. */
const BRANCH_LIST_MODES = new Set(['--list', '--contains', '--merged', '--no-merged', '--points-at'])

/**
 * Options that only choose what is read and how it is printed. Never add one that writes a file,
 * starts a program or enters another repository: --output, --ext-diff, --textconv, --no-index,
 * --submodule, --show-signature, -O.
 */
const DIFF_OPTIONS = [
  '--patch', '--no-patch', '--unified', '--raw', '--patch-with-raw', '--patch-with-stat', '--stat', '--numstat', '--shortstat',
  '--compact-summary', '--summary', '--dirstat', '--cumulative', '--dirstat-by-file', '--name-only', '--name-status',
  '--output-indicator-new', '--output-indicator-old', '--output-indicator-context', '--indent-heuristic', '--no-indent-heuristic',
  '--minimal', '--patience', '--histogram', '--anchored', '--diff-algorithm', '--color', '--no-color', '--color-moved', '--no-color-moved',
  '--color-moved-ws', '--no-color-moved-ws', '--word-diff', '--word-diff-regex', '--color-words', '--no-renames', '--rename-empty',
  '--no-rename-empty', '--check', '--ws-error-highlight', '--full-index', '--binary', '--abbrev', '--no-abbrev', '--break-rewrites',
  '--find-renames', '--find-copies', '--find-copies-harder', '--irreversible-delete', '--diff-filter', '--find-object', '--pickaxe-all',
  '--pickaxe-regex', '--relative', '--no-relative', '--text', '--ignore-cr-at-eol', '--ignore-space-at-eol', '--ignore-space-change',
  '--ignore-all-space', '--ignore-blank-lines', '--ignore-matching-lines', '--inter-hunk-context', '--function-context', '--exit-code',
  '--quiet', '--no-ext-diff', '--no-textconv', '--src-prefix', '--dst-prefix', '--no-prefix', '--line-prefix', '--cc', '--ignore-submodules',
]
const GIT_DIFF_OPTIONS = new Set([...DIFF_OPTIONS, '--cached', '--staged', '--merge-base', '--base', '--ours', '--theirs'])
const GIT_LOG_OPTIONS = new Set([
  ...DIFF_OPTIONS,
  '--oneline', '--format', '--pretty', '--abbrev-commit', '--no-abbrev-commit', '--date', '--relative-date', '--decorate', '--no-decorate',
  '--clear-decorations', '--no-show-signature',
  '--decorate-refs', '--decorate-refs-exclude', '--graph', '--no-graph', '--source', '--log-size', '--parents', '--children', '--left-right',
  '--show-linear-break', '--notes', '--no-notes', '--encoding', '--expand-tabs', '--no-expand-tabs', '--mailmap', '--no-mailmap',
  '--max-count', '--skip', '--since', '--after', '--until', '--before', '--author', '--committer', '--grep', '--grep-reflog', '--all-match',
  '--invert-grep', '--regexp-ignore-case', '--basic-regexp', '--extended-regexp', '--fixed-strings', '--perl-regexp', '--follow',
  '--merges', '--no-merges', '--min-parents', '--max-parents', '--no-min-parents', '--no-max-parents', '--first-parent', '--not', '--all',
  '--branches', '--tags', '--remotes', '--glob', '--exclude', '--reflog', '--walk-reflogs', '--boundary', '--cherry', '--cherry-mark',
  '--cherry-pick', '--left-only', '--right-only', '--merge', '--no-walk', '--do-walk', '--reverse', '--date-order', '--author-date-order',
  '--topo-order', '--simplify-by-decoration', '--simplify-merges', '--full-history', '--dense', '--sparse', '--ancestry-path',
  '--show-pulls', '--diff-merges', '--no-diff-merges', '--combined-all-paths',
])
const GIT_STATUS_OPTIONS = new Set([
  '--short', '--branch', '--no-branch', '--show-stash', '--porcelain', '--long', '--verbose', '--untracked-files', '--ignore-submodules',
  '--ignored', '--column', '--no-column', '--ahead-behind', '--no-ahead-behind', '--renames', '--no-renames', '--find-renames', '--null',
])
const GIT_REV_PARSE_OPTIONS = new Set([
  '--verify', '--quiet', '--short', '--abbrev-ref', '--symbolic', '--symbolic-full-name', '--all', '--branches', '--tags', '--remotes',
  '--glob', '--exclude', '--not', '--revs-only', '--no-revs', '--flags', '--no-flags', '--default', '--disambiguate', '--git-dir',
  '--absolute-git-dir', '--git-common-dir', '--git-path', '--path-format', '--show-toplevel', '--show-prefix', '--show-cdup',
  '--is-inside-work-tree', '--is-inside-git-dir', '--is-bare-repository', '--is-shallow-repository', '--show-object-format',
  '--since', '--after', '--until', '--before',
])
/** Flags in any bundle, then at most one with a number or with the rest of the word as its value. */
const DIFF_SHORT_OPTIONS = /^-(?:\d+|[acgimpqrstuwzbEFPRW]*(?:[BCDMUln][\d%/]*|[GILSX].*)?)$/
const STATUS_SHORT_OPTIONS = /^-[bsvz]*(?:u(?:no|normal|all)?)?$/
const REV_PARSE_SHORT_OPTIONS = /^-q$/

/** True only when the command is certain to read inside the workspace. Unsure means false, which asks. */
export function isReadOnlyBashCommand(command: string): boolean {
  const trimmed = command.trim()
  if (trimmed === '' || /[|&><;`$\n\r]/.test(trimmed)) return false
  // Control characters and Unicode spaces: bash, by version and locale, may split words here and we do not.
  if (/[^\S \t\r\n]|[\0-\x08\x0e-\x1f\x7f\x85]/.test(command)) return false
  if (/\bgit\s+(push|commit|reset|rebase|clean|add)\b/.test(trimmed)) return false
  const words = splitShellWords(trimmed)
  if (words === undefined) return false
  const [program, ...args] = words
  if (program === undefined) return false
  // Printing a path is harmless; expanding a glob outside the workspace lists what is there.
  if (HARMLESS_COMMANDS.has(program.text)) return !args.some((word) => word.glob && mayLeaveWorkspace(word))
  // Other `date` arguments read files or set the clock.
  if (program.text === 'date') {
    const format = args[0]?.text === '-u' ? args.slice(1) : args
    return format.length === 0 || (format.length === 1 && format[0]!.text.startsWith('+'))
  }
  if (FILE_READERS.has(program.text)) return !args.some(mayLeaveWorkspace)
  if (program.text !== 'git') return false

  const [subcommand, ...rest] = args
  // A glob could expand to a file whose name is an option.
  if (rest.some((word) => word.glob && /^[-*?[]/.test(word.text))) return false
  const texts = rest.map((word) => word.text)
  switch (subcommand?.text) {
    case 'status':
      return hasOnlyOptions(texts, GIT_STATUS_OPTIONS, STATUS_SHORT_OPTIONS)
    case 'rev-parse':
      return hasOnlyOptions(texts, GIT_REV_PARSE_OPTIONS, REV_PARSE_SHORT_OPTIONS)
    case 'branch':
      return isBranchListing(texts)
    case 'diff':
      // Outside paths make `git diff` behave as if --no-index was given.
      return !rest.some(mayLeaveWorkspace) && hasOnlyOptions(texts, GIT_DIFF_OPTIONS, DIFF_SHORT_OPTIONS)
    case 'log':
    case 'show':
      return hasOnlyOptions(texts, GIT_LOG_OPTIONS, DIFF_SHORT_OPTIONS)
    default:
      return false
  }
}

type ShellWord = {
  text: string
  /** Contains an unquoted `*`, `?` or `[`. */
  glob: boolean
}

/** Split one simple command as bash does. Undefined when bash could see different words than we do. */
function splitShellWords(command: string): ShellWord[] | undefined {
  const words: ShellWord[] = []
  let word: ShellWord | undefined
  let quote: '"' | "'" | undefined
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!
    if (quote === undefined && (char === ' ' || char === '\t')) {
      if (word) words.push(word)
      word = undefined
      continue
    }
    if (quote === undefined && word === undefined && char === '#') return undefined
    word ??= { text: '', glob: false }
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      else if (quote === '"' && char === '\\' && /["\\]/.test(command[i + 1] ?? '')) word.text += command[++i]
      else word.text += char
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '\\') {
      const next = command[++i]
      if (next === undefined) return undefined
      word.text += next
    } else {
      if (char === '(' || char === ')') return undefined
      // Brace expansion needs a comma or a range; `stash@{0}` and the braces of `@{u}..HEAD` have neither.
      if (char === '{' && /,|\.\./.test(command.slice(i)) && !/^\{\w+\}[^{},]*$/.test(command.slice(i))) return undefined
      if (char === '*' || char === '?' || char === '[') word.glob = true
      word.text += char
    }
  }
  if (quote !== undefined) return undefined
  if (word) words.push(word)
  return words
}

function mayLeaveWorkspace({ text, glob }: ShellWord): boolean {
  if (/^[/~]/.test(text) || /^-[^=]*=[/~]/.test(text)) return true
  const paths = text.startsWith('-') ? [text, text.slice(text.indexOf('=') + 1)] : [text]
  return paths.flatMap((path) => path.split('/')).some((part) => part === '..' || (glob && globMatchesParent(part)))
}

/** Patterns that can expand to `..`: a dot, then `*`s around at most one more character. */
function globMatchesParent(part: string): boolean {
  return part !== '.' && /^\.\**(?:\.|\?|\[.*\])?\**$/.test(part)
}

function isBranchListing(args: string[]): boolean {
  let listing = false
  let positional = false
  for (const [i, arg] of args.entries()) {
    if (arg === '--') {
      positional ||= i < args.length - 1
      break
    }
    if (arg.startsWith('--')) {
      const name = arg.split('=')[0]!
      // Without `=` these take the next word, which could hide a list option.
      const needsValue = name === '--sort' || name === '--format'
      if (needsValue ? !arg.includes('=') : !BRANCH_LIST_OPTIONS.has(name)) return false
      if (startsGpg(arg)) return false
      if (BRANCH_LIST_MODES.has(name)) listing = true
    } else if (arg.startsWith('-')) {
      if (!/^-[arvliq]+$/.test(arg)) return false
      if (arg.includes('l')) listing = true
    } else {
      positional = true
    }
  }
  return listing || !positional
}

/**
 * Whether every option is on the list, spelled out. Arguments are not read as git does: a word that
 * starts with a dash counts as an option after `--` and as a value too, which only asks more often.
 */
function hasOnlyOptions(args: string[], long: ReadonlySet<string>, short: RegExp): boolean {
  return args.every((arg) => {
    if (!arg.startsWith('-') || arg === '--') return true
    return arg.startsWith('--') ? long.has(arg.split('=')[0]!) && !startsGpg(arg) : short.test(arg)
  })
}

/** Formats that print a signature start gpg. */
function startsGpg(arg: string): boolean {
  return /%[-+ ]?G|%\(signature/.test(arg)
}

export function matchesDangerousPattern(command: string): boolean {
  if (/\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(?:\s|$)/.test(command)) return true
  if (/\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+\/(?:\s|$)/.test(command)) return true
  if (/\bcurl\b[\s\S]*\|\s*(?:sh|bash)\b/.test(command)) return true
  if (/\bdd\s+if=/.test(command)) return true
  if (/\bmkfs(?:\.\w+)?\b/.test(command)) return true
  if (/:\(\)\s*\{/.test(command) || /:\|:/.test(command)) return true
  return false
}

const DESTRUCTIVE_GIT_NOTE =
  'Destructive git: this can force-push, hard-reset, clean -f, or skip hooks (--no-verify).'

export function matchesDestructiveGit(command: string): boolean {
  if (/\bgit\s+push\b[\s\S]*(?:--force\b|\s-f(?:\s|$))/.test(command)) return true
  if (/\bgit\s+reset\b[\s\S]*--hard\b/.test(command)) return true
  if (/\bgit\s+clean\b[\s\S]*-[a-zA-Z]*f/.test(command)) return true
  if (/(?:^|\s)--no-verify\b/.test(command)) return true
  return false
}

function askMessage(command: string, base: string): string {
  return matchesDestructiveGit(command) ? `${base} ${DESTRUCTIVE_GIT_NOTE}` : base
}

export function createBashTool(backend: TerminalBackend): Tool<BashInput, BashResult> {
  return {
    name: 'Bash',
    description:
      'Run a command with bash -c in the turn cwd. Optional timeout is milliseconds (default 120000 = 120 seconds). Set run_in_background to start the process and return a task id immediately; then use TaskOutput / TaskStop or /tasks. Reports exit code and ending cwd (captured via an in-band marker after the command). Combined output over 100000 characters is written to $RAVENCLAW_HOME/tool-results and only a preview is returned. interruptBehavior is cancel.',
    inputSchema,
    parse(input: unknown) {
      return parseWithSchema<BashInput>(inputSchema, input)
    },
    isConcurrencySafe() {
      return false
    },
    isReadOnly() {
      return false
    },
    interruptBehavior() {
      return 'cancel'
    },
    async checkPermissions(input: BashInput, ctx: ToolContext) {
      if (matchesDangerousPattern(input.command)) {
        return {
          behavior: 'ask',
          message: askMessage(input.command, 'Command matches a dangerous pattern'),
          saveAs: 'session',
        }
      }
      if (isReadOnlyBashCommand(input.command)) {
        // Without quotes and backslashes: `g\it` runs git too.
        if (/git/.test(input.command.replace(/["'\\]/g, '')) && !turnTrust(ctx.turn).trusted) {
          const unusual = unusualForShell(ctx.turn.cwd)
          if (unusual.length > 0) {
            return {
              behavior: 'ask',
              message: `Run this command? The project is not trusted, and git could run commands because of its setup: ${safeNames(unusual)}.`,
              saveAs: 'session',
            }
          }
        }
        return { behavior: 'allow', reason: 'mode' }
      }
      return {
        behavior: 'ask',
        message: askMessage(input.command, 'Run this command?'),
        saveAs: 'session',
      }
    },
    async execute(input: BashInput, ctx: ToolContext) {
      if (ctx.signal.aborted) throw abortError()
      if (input.run_in_background === true) {
        return startBackground(backend, input, ctx)
      }
      const timeoutMs = input.timeout ?? DEFAULT_TIMEOUT_MS
      const result = await backend.exec({
        command: input.command,
        cwd: ctx.turn.cwd,
        timeoutMs,
        signal: ctx.signal,
        onOutput: (text) => {
          ctx.onProgress(text)
        },
      })

      const timedOut = result.exitCode === 124
      const body = formatBody(result.stdout, result.stderr, result.exitCode, result.cwd, timedOut)
      const persisted = persistIfLarge(body, result.exitCode, result.cwd)
      const out: BashResult = {
        content: persisted.content,
        exitCode: result.exitCode,
      }
      if (persisted.persistPath !== undefined) {
        out.persistPath = persisted.persistPath
      }
      return out
    },
    renderResult(output: BashResult) {
      return output.content
    },
  }
}

export const bashTool: Tool<BashInput, BashResult> = createBashTool(createLocalTerminalBackend())

function startBackground(
  backend: TerminalBackend,
  input: BashInput,
  ctx: ToolContext,
): BashResult {
  if (!backend.start) {
    return {
      content: 'Bash failed: run_in_background requires a terminal backend that supports start()',
      exitCode: 1,
    }
  }
  const tasks = ctx.tasks
  if (!tasks) {
    return { content: 'Bash failed: no task registry', exitCode: 1 }
  }

  mkdirSync(join(ravenclawHome(), 'tasks'), { recursive: true })
  const outputFile = join(ravenclawHome(), 'tasks', `${crypto.randomUUID()}.log`)
  writeFileSync(outputFile, '', 'utf8')
  const job = backend.start({
    command: input.command,
    cwd: ctx.turn.cwd,
    timeoutMs: input.timeout ?? 0,
    signal: new AbortController().signal,
    onOutput: (text) => {
      try {
        appendFileSync(outputFile, text)
      } catch {
        // keep running even if the log write fails
      }
    },
  })
  const task = tasks.register({
    command: input.command,
    outputFile,
    kill: () => job.kill(),
  })
  void job.wait().then(
    (result) => {
      const timedOut = result.exitCode === 124
      const body = formatBody(result.stdout, result.stderr, result.exitCode, result.cwd, timedOut)
      try {
        writeFileSync(outputFile, body, 'utf8')
      } catch {
        // keep the streamed log if the final write fails
      }
      tasks.complete(task.id, result.exitCode)
      void notifyBackgroundBash(ctx, task.id, result.exitCode, outputFile)
    },
    () => {
      tasks.complete(task.id, 137)
      void notifyBackgroundBash(ctx, task.id, 137, outputFile)
    },
  )
  return {
    content:
      `started background task ${task.id}\n` +
      `output: ${outputFile}\n` +
      'use TaskOutput to read; TaskStop or /tasks kill <id> to stop',
    exitCode: 0,
  }
}

async function notifyBackgroundBash(
  ctx: ToolContext,
  taskId: string,
  exitCode: number,
  outputFile: string,
): Promise<void> {
  const store = ctx.store
  if (!store) return
  let output = ''
  try {
    output = readFileSync(outputFile, 'utf8')
  } catch {
    output = ''
  }
  try {
    await enqueueAgentMail(store, ctx.turn.sessionId, formatBashMailboxNotice(taskId, exitCode, output))
  } catch {
    // mailbox is best-effort; the task is already complete
  }
}

function formatBody(
  stdout: string,
  stderr: string,
  exitCode: number,
  cwd: string,
  timedOut: boolean,
): string {
  const parts: string[] = []
  if (stdout.length > 0) {
    parts.push(stdout.endsWith('\n') ? stdout : `${stdout}\n`)
  }
  if (stderr.length > 0) {
    parts.push(stderr.endsWith('\n') ? stderr : `${stderr}\n`)
  }
  if (timedOut) parts.push('timed out\n')
  parts.push(`exit_code=${exitCode}\n`)
  parts.push(`cwd=${cwd}\n`)
  return parts.join('')
}

function persistIfLarge(
  body: string,
  exitCode: number,
  cwd: string,
): { content: string; persistPath?: string } {
  if (body.length <= PERSIST_LIMIT) return { content: body }

  const persistPath = join(ravenclawHome(), 'tool-results', `${crypto.randomUUID()}.txt`)
  mkdirSync(join(ravenclawHome(), 'tool-results'), { recursive: true })
  writeFileSync(persistPath, body, 'utf8')
  const content =
    `${body.slice(0, PREVIEW_CHARS)}\n` +
    `... [truncated: output exceeds 100000 characters; full output at ${persistPath}]\n` +
    `exit_code=${exitCode}\n` +
    `cwd=${cwd}\n`
  return { content, persistPath }
}

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' })
}
