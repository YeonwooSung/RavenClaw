import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { lstatSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { safeNames } from './safe-text'
import { TRUST_ADVICE, type ProjectTrust } from './trust'

const GUARD_TIMEOUT_MS = 5_000
const GIT_TIMEOUT_MS = 30_000
const GUARD_MAX_BUFFER = 64 * 1024 * 1024

const UNREADABLE = 'a git configuration that could not be read'

type Check = (value: string, key?: string) => boolean

const isFlag: Check = (value) => /^(|true|false|yes|no|on|off|\d+)$/i.test(value)
/** One line that no command reads as an option. */
const isPlain: Check = (value) => !/^-|[\0-\x1f\x7f]/.test(value)
const isWord: Check = (value) => /^\w[\w./-]*$/.test(value)

/** A remote that git reaches with its own transports. `name::address` starts the program `git-remote-name`. */
const isUrl: Check = (value) => {
  if (value === '' || !isPlain(value) || /^[^/[]*::/.test(value)) return false
  const scheme = /^([^/:]*):\/\//.exec(value)?.[1]
  if (scheme !== undefined && !/^(https?|ssh|git|file)$/i.test(scheme)) return false
  // ssh would read a host that starts with a dash as an option.
  return !/^(\w+:\/\/)?([^/]*@)?-/.test(value)
}

/** What `git lfs install --local` writes. Any other program in a filter is one the repository chose. */
const LFS_FILTER: Readonly<Record<string, string>> = {
  'filter.lfs.clean': 'git-lfs clean -- %f',
  'filter.lfs.smudge': 'git-lfs smudge -- %f',
  'filter.lfs.process': 'git-lfs filter-process',
  'filter.lfs.required': 'true',
}

/**
 * Hooks that no git command in a shell starts without a question, checked with real git in the tests.
 * Git LFS and pre-commit write some of them into every clone. Never add `post-index-change`, which
 * `git status` and `git diff` start, or a name that git does not document.
 */
const QUIET_HOOKS = new Set([
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg',
  'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'pre-auto-gc', 'post-rewrite',
])
const HOOKS_PATH = 'core.hookspath'

/** For `lfs.<url>.<name>`. */
const isLfsUrl = (key = '') => isUrl(key.slice('lfs.'.length, key.lastIndexOf('.')))

/**
 * Every setting that `git init`, `git clone`, `git branch`, `git sparse-checkout`, `git submodule`,
 * Git LFS and common hosts write, with a check of the value. Git has too many settings that name a command, a
 * path or a helper, and adds more, so this lists the harmless ones. Never add one of the others.
 */
const HARMLESS: ReadonlyArray<[key: RegExp, isHarmless: Check]> = [
  [/^core\.(repositoryformatversion|filemode|bare|ignorecase|precomposeunicode|symlinks|longpaths|sparsecheckout|sparsecheckoutcone)$/, isFlag],
  [/^core\.logallrefupdates$/, (value) => isFlag(value) || value === 'always'],
  [/^core\.(autocrlf|eol)$/, (value) => isFlag(value) || /^(input|lf|crlf|native)$/.test(value)],
  [/^extensions\.worktreeconfig$/, isFlag],
  [/^extensions\.(objectformat|refstorage)$/, (value) => /^(sha1|sha256|files|reftable)$/.test(value)],
  [/^index\.sparse$/, isFlag],
  [/^gc\.auto$/, isFlag],
  [/^(fetch\.prune|rerere\.enabled)$/, isFlag],
  [/^merge\.conflictstyle$/, (value) => /^(merge|diff3|zdiff3)$/.test(value)],
  // Only the scripts of git-flow read these.
  [/^gitflow\.(?!path\.)/, (value) => value === '' || isWord(value)],
  [/^init\.defaultbranch$/, isWord],
  // Only off: signing starts a program. People turn it off for one repository.
  [/^commit\.gpgsign$/, (value) => /^(false|no|off|0)$/i.test(value)],
  [/^remote\..+\.(url|pushurl)$/, isUrl],
  [/^remote\..+\.(fetch|tagopt|prune|mirror|gh-resolved)$/, (value) => isPlain(value) || value === '--no-tags' || value === '--tags'],
  [/^branch\..+\.description$/, () => true],
  [/^branch\..+\.(?!mergeoptions$)[^.]+$/, (value) => isPlain(value) && !/^[^/[]*::/.test(value)],
  [/^user\.(name|email|signingkey)$/, isPlain],
  [/^submodule\..+\.url$/, isUrl],
  [/^submodule\.(.+\.)?active$/, isPlain],
  [/^pull\.(rebase|ff)$/, isWord],
  [/^push\.(default|autosetupremote|followtags|recursesubmodules)$/, isWord],
  // GitHub Actions and GitLab runners put their token here.
  [/^http\..+\.extraheader$/, isPlain],
  // Never add the other settings of LFS: transfer agents and extensions are programs.
  [/^lfs\.repositoryformatversion$/, (value) => /^\d+$/.test(value)],
  [/^lfs\..+\.access$/, (value, key) => /^(none|basic|private|negotiate|ntlm)$/.test(value) && isLfsUrl(key)],
  [/^lfs\..+\.locksverify$/, (value, key) => /^(true|false)$/.test(value) && isLfsUrl(key)],
  [/^filter\.lfs\.(clean|smudge|process|required)$/, (value, key = '') => value === LFS_FILTER[key]],
]

/** Turned off for every git call in a project that is not trusted. They go before the subcommand. */
const INERT_OPTIONS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'diff.submodule=short']
const INERT_ENV = {
  GIT_NO_LAZY_FETCH: '1',
  GIT_OPTIONAL_LOCKS: '0',
  // Unlike protocol.allow, the repository cannot override this one.
  GIT_ALLOW_PROTOCOL: 'none',
}

/** These read references and configuration only, never the index, the files or a filter. */
const REFERENCE_COMMANDS = new Set(['rev-parse', 'symbolic-ref', 'config'])
/** These start git inside the submodules that are checked out. */
const SUBMODULE_COMMANDS = new Set(['add', 'commit', 'reset'])

export interface GitResult {
  ok: boolean
  stdout: string
  stderr: string
  /** Not started: see `gitRefusal`. `stderr` says why. */
  refused?: true
}

export interface GitOptions {
  /** Without one the project counts as not trusted. */
  trust?: ProjectTrust | undefined
  maxBuffer?: number
  indexFile?: string
  input?: string
  timeoutMs?: number
}

/**
 * The only way the harness runs git in a user's repository. In a project that is not trusted hooks,
 * fsmonitor and transports are off, and a repository that is not plain is not read at all.
 */
export function runGit(cwd: string, args: string[], opts: GitOptions = {}): GitResult {
  const trusted = opts.trust?.trusted === true
  const at = subcommandIndex(args)
  const command = args[at] ?? ''
  if (!trusted && !REFERENCE_COMMANDS.has(command)) {
    const refusal = gitRefusal(cwd, opts.trust) ??
      (SUBMODULE_COMMANDS.has(command) && hasCheckedOutSubmodule(cwd, gitEnv()) ? refusalText(['submodules that are checked out']) : undefined)
    if (refusal !== undefined) return { ok: false, stdout: '', stderr: refusal, refused: true }
  }
  const quiet = !trusted && (command === 'status' || command === 'diff')
    ? [...args.slice(0, at + 1), '--ignore-submodules=all', ...args.slice(at + 1)]
    : args
  const env = { ...gitEnv(), ...(trusted ? {} : INERT_ENV), ...(opts.indexFile !== undefined ? { GIT_INDEX_FILE: opts.indexFile } : {}) }
  try {
    const result = spawnSync('git', [...(trusted ? ['-c', 'core.fsmonitor=false'] : INERT_OPTIONS), ...quiet], {
      cwd,
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
      ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      env,
    })
    // Without a start or a normal exit, git itself says nothing.
    return { ok: result.status === 0, stdout: result.stdout ?? '', stderr: result.stderr || result.error?.message || '' }
  } catch (error) {
    return { ok: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) }
  }
}

/** Why the harness does not read the files or the index of this repository. Undefined when it may. */
export function gitRefusal(cwd: string, trust: ProjectTrust | undefined): string | undefined {
  if (trust?.trusted === true) return undefined
  const unusual = unusualGitSetup(cwd)
  return unusual.length === 0 ? undefined : refusalText(unusual)
}

function refusalText(unusual: string[]): string {
  return `the project is not trusted and its git setup is not a plain one: ${safeNames(unusual)}. ` +
    `It could run commands. ${TRUST_ADVICE}`
}

/**
 * What keeps a repository from being plain: settings of its own configuration that are not known to
 * be harmless. Empty for a plain repository, outside a repository, and without git. Hooks and
 * `core.hooksPath` do not count, because `runGit` turns them off.
 * A clone never brings these, but an unpacked archive, a shared folder or a command can.
 * `.gitattributes` alone runs nothing: it can only name drivers that the configuration defines.
 */
export function unusualGitSetup(cwd: string, env: NodeJS.ProcessEnv = gitEnv()): string[] {
  const dirs = gitDirs(cwd, env)
  if (dirs === undefined) return []
  if (dirs === 'unreadable') return [UNREADABLE]
  return unknownSettings(cwd, env)?.filter((key) => key !== HOOKS_PATH) ?? [UNREADABLE]
}

/**
 * Hooks that a git command in a shell could start. `core.hooksPath` always counts: it often names a
 * folder in the work tree, where the files can change between two commands.
 */
export function unusualHooks(cwd: string, env: NodeJS.ProcessEnv = gitEnv()): string[] {
  const dirs = gitDirs(cwd, env)
  if (dirs === undefined || dirs === 'unreadable') return []
  const setting = unknownSettings(cwd, env)?.includes(HOOKS_PATH) === true ? [HOOKS_PATH] : []
  try {
    const files = readdirSync(join(dirs.common, 'hooks')).filter((name) => !name.endsWith('.sample') && !QUIET_HOOKS.has(name))
    return [...setting, ...files.map((name) => `hook ${name}`)]
  } catch (error) {
    return isNotFound(error) ? setting : [...setting, 'a hooks folder that could not be read']
  }
}

/** What a git command the agent runs could start in this repository. It also looks into submodules. */
export function unusualForShell(cwd: string): string[] {
  // The shell inherits this environment, so a GIT_DIR in it counts here.
  const env = process.env
  const unusual = [...unusualGitSetup(cwd, env), ...unusualHooks(cwd, env)]
  if (unusual.length > 0) return unusual
  const dirs = gitDirs(cwd, env)
  if (dirs === undefined) return []
  // Set by the user, but it makes `git log -p` start git in a nested repository.
  if (guardGit(cwd, ['config', 'diff.submodule'], env, [])?.stdout.trim() === 'diff') return ['your setting diff.submodule=diff']
  const submodules = dirs === 'unreadable' || [dirs.own, dirs.common].some((dir) => exists(join(dir, 'modules'))) || hasCheckedOutSubmodule(cwd, env)
  return submodules ? ['submodules with a configuration of their own'] : []
}

/** Settings of the repository and of this worktree, with included files, that are not on the list. */
function unknownSettings(cwd: string, env: NodeJS.ProcessEnv): string[] | undefined {
  const result = guardGit(cwd, ['config', '-z', '--show-scope', '--includes', '--list'], env)
  if (result === undefined || result.status !== 0) return undefined
  // scope NUL key LF value NUL, and only the key for `[section] key` without a value.
  const fields = result.stdout.split('\0')
  if (fields.pop() !== '' || fields.length % 2 !== 0) return undefined
  const found = new Set<string>()
  for (let i = 0; i < fields.length; i += 2) {
    const scope = fields[i]
    // Apple's git reports the settings that come with Xcode as `unknown`.
    if (scope === 'system' || scope === 'global' || scope === 'command' || scope === 'unknown') continue
    if (scope !== 'local' && scope !== 'worktree') return undefined
    const entry = fields[i + 1] ?? ''
    const end = entry.indexOf('\n')
    const key = end < 0 ? entry : entry.slice(0, end)
    const value = end < 0 ? 'true' : entry.slice(end + 1)
    // The first matching row decides, so a general one cannot loosen it.
    if (HARMLESS.find(([pattern]) => pattern.test(key))?.[1](value, key) !== true) found.add(key)
  }
  return [...found]
}

/** Whether the index lists a repository that is there. Git reads its configuration too. */
function hasCheckedOutSubmodule(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const top = guardGit(cwd, ['rev-parse', '--show-toplevel'], env)
  // A bare repository has no files.
  if (top === undefined || top.status !== 0) return false
  const root = top.stdout.replace(/\r?\n$/, '')
  const index = guardGit(root, ['ls-files', '-s', '-z'], env)
  if (index === undefined || index.status !== 0) return true
  return index.stdout.split('\0').some((entry) => entry.startsWith('160000 ') && exists(join(root, entry.slice(entry.indexOf('\t') + 1), '.git')))
}

/** The git directory and the one that its linked worktrees share. Undefined outside a repository. */
function gitDirs(cwd: string, env: NodeJS.ProcessEnv): { own: string; common: string } | 'unreadable' | undefined {
  const result = guardGit(cwd, ['rev-parse', '--git-dir', '--git-common-dir'], env)
  if (result === undefined) return undefined
  if (result.status !== 0) return /not a git repository/.test(result.stderr) ? undefined : 'unreadable'
  const [own, common, ...rest] = result.stdout.replace(/\n$/, '').split('\n')
  if (!own || !common || rest.length > 0) return 'unreadable'
  return { own: resolve(cwd, own), common: resolve(cwd, common) }
}

/** Undefined when git cannot be started: it is not installed or `cwd` is gone. */
function guardGit(cwd: string, args: string[], env: NodeJS.ProcessEnv, options = INERT_OPTIONS): SpawnSyncReturns<string> | undefined {
  const guardEnv: NodeJS.ProcessEnv = { ...env, ...INERT_ENV, LC_ALL: 'C' }
  // Only `git config` reads it, so the check would see other settings than the command.
  delete guardEnv.GIT_CONFIG
  try {
    const result = spawnSync('git', [...options, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: GUARD_TIMEOUT_MS,
      maxBuffer: GUARD_MAX_BUFFER,
      // English messages, to tell "not a git repository" from other errors.
      env: guardEnv,
    })
    return isNotFound(result.error) ? undefined : result
  } catch (error) {
    // Bun 1.1.29 throws what later versions return.
    if (isNotFound(error)) return undefined
    throw error
  }
}

/** Without the variables that would point git at another repository or configuration than those of `cwd`. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  delete env.GIT_CONFIG
  return env
}

function subcommandIndex(args: string[]): number {
  let at = 0
  while (args[at]?.startsWith('-') === true) at += args[at] === '-c' ? 2 : 1
  return at
}

function exists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    return !isNotFound(error)
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
}
