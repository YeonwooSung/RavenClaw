import {
  agentCatalog,
  buildSystemParts,
  discoverSkills,
  DEFAULT_SYNTAX_THEME,
  isInstructionFilesMode,
  isSyntaxTheme,
  SYNTAX_THEMES,
  writeHomeInstructionFiles,
  writeHomeSyntaxTheme,
  formatTasksNotice,
  formatUndoNotice,
  followupNotice,
  getModelProfile,
  LIFECYCLE_EVENTS,
  parseTasksArg,
  ravenclawHome,
  scanTeamOnboarding,
  setSkillDisabled,
  applySessionDraftPr,
  clearSessionJobError,
  enterSessionWorktree,
  getSessionWorktree,
  isRestoredNotes,
  midTurnKind,
  profileOverridesFor,
  setJobAutoCommit,
  setSessionJobError,
  untrustedProject,
  type ProjectTrust,
  type InstructionFilesMode,
  type Message,
  type SessionBranchNode,
  type SyntaxTheme,
  SHARED_WITH_BRANCH,
} from '@ravenclaw/core'
import {
  INTERVIEW_PROMPT,
  LEARN_PROMPT,
  RELOAD_NOTICE,
  REVIEW_PROMPT,
  SLASH_HELP,
  TASKS_NOTICE,
  formatContextNotice,
  formatCrewTurn,
  formatOnboardingTurn,
  formatPermissionsNotice,
  parseCrewArg,
  type SlashResult,
} from '../commands'
import { formatBranchNotice, parseBranchArg } from '../branch-cmd'
import { formatPublicConfig } from '../config-print'
import { copyConversationToClipboard, formatConversationMarkdown } from '../copy-conversation'
import { formatCostNotice } from '../cost-format'
import { applyCronMutate } from '../cron-cmd'
import { type CliRuntime, parsePermissionMode } from '../engine'
import { formatMcpList } from '../mcp-list'
import { applySessionTitle } from '../resume'
import { runSessionReview } from '../review'
import { searchNotice } from '../search'
import { formatSkillShow, formatSkillsList, parseSkillsSlashArg, runSkillsPrune } from '../skills-list'
import { startSessionPlay, stopSessionPlay } from '../play'

const HOST_ONLY = new Set([
  'quit',
  'stop',
  'clear',
  'resume',
  'diff',
  'logs',
  'terminal',
  'retry',
  'queue',
  'loop',
  'bash',
])

export interface SlashHost {
  runtime(): CliRuntime
  notice(text: string): void
  runTurn(prompt: string): void | Promise<void>
  onModelChanged?(model: string): void
  onModeChanged?(mode: string): void
  onThemeChanged?(theme: SyntaxTheme): void
  onBranched?(messages: Message[]): void
  writeOsc52?(text: string): void
  gh?: (args: string[], cwd: string) => { ok: boolean; stdout: string; stderr: string }
  openPlay?: (argv: string[]) => { ok: boolean } | Promise<{ ok: boolean }>
}

export async function dispatchSharedSlash(
  parsed: Extract<SlashResult, { type: 'command' }>,
  host: SlashHost,
): Promise<'handled' | 'host'> {
  if (HOST_ONLY.has(parsed.name)) return 'host'

  const runtime = host.runtime()
  switch (parsed.name) {
    case 'help':
    case '?':
      host.notice(SLASH_HELP)
      return 'handled'
    case 'theme': {
      const theme = parsed.arg?.trim().toLowerCase()
      if (!theme) {
        host.notice(`Syntax highlighting theme: ${runtime.config.syntaxTheme ?? DEFAULT_SYNTAX_THEME}\nUse /theme ${SYNTAX_THEMES.join('|')}`)
      } else if (!isSyntaxTheme(theme)) {
        host.notice(`usage: /theme ${SYNTAX_THEMES.join('|')}`)
      } else {
        try {
          writeHomeSyntaxTheme(runtime.config.home ?? ravenclawHome(), theme)
        } catch {
          host.notice('failed to save syntax theme in config.yaml')
          return 'handled'
        }
        runtime.config.syntaxTheme = theme
        host.onThemeChanged?.(theme)
        host.notice(`Syntax highlighting theme: ${theme}`)
      }
      return 'handled'
    }
    case 'compact':
      try {
        await runtime.engine.compactNow()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (
          message === SHARED_WITH_BRANCH ||
          message === 'compact boundary is not on this path'
        ) {
          host.notice(message)
          return 'handled'
        }
        throw error
      }
      host.notice('compact requested')
      return 'handled'
    case 'cost':
      host.notice(
        formatCostNotice({
          usage: runtime.engine.session.usage,
          profile: runtime.config.profile,
          funding: runtime.engine.session.funding,
          ...(runtime.remainingSessions !== undefined ? { remaining: runtime.remainingSessions } : {}),
          compactGeneration: runtime.engine.session.compactGeneration,
        }),
      )
      return 'handled'
    case 'model': {
      const session = runtime.engine.session
      if (parsed.arg === undefined || parsed.arg.trim() === '') {
        host.notice(`model ${session.model}`)
        return 'handled'
      }
      const id = parsed.arg.trim()
      let profile: ReturnType<typeof getModelProfile>
      if (runtime.modelResolver !== undefined) {
        // Resolver profile: global contextWindow stays on the configured model.
        const resolved = runtime.modelResolver.resolve(id)
        if (!resolved.ok) {
          host.notice(`model ${id}: ${resolved.error}`)
          return 'handled'
        }
        profile = resolved.profile
        await runtime.engine.setModel(profile, resolved.provider)
        // /new, resume, and /review build from runtime.provider + config.
        runtime.provider = resolved.provider
        runtime.config.provider = resolved.providerKind
      } else {
        profile = getModelProfile(id, profileOverridesFor(runtime.config, id))
        await runtime.engine.setModel(profile)
      }
      runtime.config.model = profile.id
      runtime.config.profile = profile
      host.onModelChanged?.(profile.id)
      await runtime.store.upsertSession(runtime.engine.session)
      host.notice(`model ${profile.id}`)
      return 'handled'
    }
    case 'reload':
      reloadSystem(runtime)
      host.notice(RELOAD_NOTICE)
      return 'handled'
    case 'tasks': {
      const parsedTasks = parseTasksArg(parsed.arg)
      if (parsedTasks.action === 'error') {
        host.notice(parsedTasks.message)
        return 'handled'
      }
      if (parsedTasks.action === 'steer') {
        const out = runtime.engine.tasks.steer(parsedTasks.id, parsedTasks.text)
        host.notice(out.ok ? `steered ${parsedTasks.id}` : `TaskSteer failed: ${out.error}`)
        return 'handled'
      }
      if (parsedTasks.action === 'kill') {
        const stopped = runtime.engine.tasks.kill(parsedTasks.id)
        host.notice(stopped ? `stopped ${stopped.id}` : `unknown task ${parsedTasks.id}`)
        return 'handled'
      }
      const listed = runtime.engine.tasks.list()
      host.notice(listed.length === 0 ? TASKS_NOTICE : formatTasksNotice(listed))
      return 'handled'
    }
    case 'undo':
      host.notice(formatUndoNotice(await runtime.engine.fileHistory.undo()))
      return 'handled'
    case 'permissions': {
      let sessionRuleCount = 0
      try {
        sessionRuleCount = (await runtime.store.listPermissionRules(runtime.engine.session.id)).length
      } catch {
        sessionRuleCount = 0
      }
      host.notice(
        formatPermissionsNotice({
          home: runtime.config.home ?? '',
          cwd: runtime.cwd,
          trusted: trustOf(runtime).trusted,
          sessionRuleCount,
        }),
      )
      return 'handled'
    }
    case 'context': {
      let messageCount = 0
      try {
        messageCount = (await runtime.store.loadSession(runtime.engine.session.id)).messages.length
      } catch {
        messageCount = 0
      }
      host.notice(formatContextNotice(runtime.engine.session.compactGeneration, messageCount))
      return 'handled'
    }
    case 'mcp':
      host.notice(formatMcpList(runtime.config.mcp?.servers ?? []))
      return 'handled'
    case 'skills':
      await dispatchSkills(parsed.arg, host, runtime)
      return 'handled'
    case 'rewind':
      host.notice((await runtime.engine.rewindLast()).notice)
      return 'handled'
    case 'add-dir':
      host.notice(
        parsed.arg === undefined || parsed.arg.trim() === ''
          ? 'usage: /add-dir <path> — this slash does not add a root; use the AddDir tool or --add-dir'
          : `this slash does not add a root; use the AddDir tool or --add-dir: ${parsed.arg}`,
      )
      return 'handled'
    case 'effort':
      host.notice(
        parsed.arg === undefined || parsed.arg.trim() === ''
          ? 'usage: /effort low|medium|high|max — hint only; does not persist (use --effort)'
          : `effort ${parsed.arg.trim()} (hint only; does not persist — use --effort)`,
      )
      return 'handled'
    case 'agents':
      host.notice(
        agentCatalog(runtime.cwd)
          .map((agent) => `${agent.id}  ${agent.displayName}`)
          .join('\n'),
      )
      return 'handled'
    case 'hooks':
      host.notice(LIFECYCLE_EVENTS.join('\n'))
      return 'handled'
    case 'steer':
      if (parsed.arg === undefined || parsed.arg.trim() === '') {
        host.notice('usage: /steer <text>')
        return 'handled'
      }
      runtime.engine.enqueueSteer(parsed.arg)
      runtime.engine.abort()
      host.notice('steered (next round)')
      return 'handled'
    case 'cron':
      host.notice(applyCronMutate(parsed.arg, runtime.cwd, runtime.config.home).text)
      return 'handled'
    case 'job': {
      const arg = parsed.arg?.trim() ?? ''
      if (arg === 'commit on' || arg === 'commit off') {
        const session = runtime.engine.session
        setJobAutoCommit(session, arg === 'commit on')
        session.updatedAt = Date.now()
        await runtime.store.upsertSession(session)
        host.notice(`job commit ${arg === 'commit on' ? 'on' : 'off'}`)
        return 'handled'
      }
      const session = runtime.engine.session
      const parent = getSessionWorktree(session.id)?.originalCwd ?? runtime.cwd
      const name = arg === '' ? undefined : arg
      const entered = enterSessionWorktree(session.id, parent, name, trustOf(runtime))
      if (!entered.ok) {
        const notice = entered.error ?? 'job failed'
        setSessionJobError(session, notice)
        session.updatedAt = Date.now()
        await runtime.store.upsertSession(session)
        host.notice(notice)
        return 'handled'
      }
      if (entered.job) session.job = entered.job
      session.cwd = entered.cwd
      runtime.cwd = entered.cwd
      clearSessionJobError(session)
      session.updatedAt = Date.now()
      await runtime.store.upsertSession(session)
      host.notice(`job ${entered.job?.shadowBranch ?? entered.cwd}`)
      return 'handled'
    }
    case 'follow': {
      const arg = parsed.arg?.trim() ?? ''
      if (arg === '') {
        host.notice(followupNotice(runtime.engine.getFollowup()))
        return 'handled'
      }
      if (arg === 'clear') {
        await runtime.engine.clearFollowup()
        host.notice('no follow-up')
        return 'handled'
      }
      const result = await runtime.engine.setFollowup(arg)
      if (!result.ok) {
        host.notice(result.notice)
        return 'handled'
      }
      host.notice(followupNotice(runtime.engine.getFollowup()))
      return 'handled'
    }
    case 'pr': {
      const session = runtime.engine.session
      if (!session.job) {
        host.notice('no job record')
        return 'handled'
      }
      const title = parsed.arg?.trim()
      const out = await applySessionDraftPr({
        job: session.job,
        cwd: session.job.worktreePath,
        trust: trustOf(runtime),
        ...(title ? { title } : {}),
        ...(host.gh ? { gh: host.gh } : {}),
        sessionId: session.id,
        loadMessages: async () => (await runtime.store.loadSession(session.id)).messages,
        persistAssistant: (sessionId, message) => runtime.store.persistAssistant(sessionId, message),
        persistToolCalls: (sessionId, message) => runtime.store.persistToolCalls(sessionId, message),
      })
      if (out.job) session.job = out.job
      if (out.ok) clearSessionJobError(session)
      else setSessionJobError(session, out.notice)
      session.updatedAt = Date.now()
      await runtime.store.upsertSession(session)
      host.notice(out.notice)
      return 'handled'
    }
    case 'copy':
      await dispatchCopy(host, runtime)
      return 'handled'
    case 'interview':
      await host.runTurn(INTERVIEW_PROMPT)
      return 'handled'
    case 'crew': {
      const parsedCrew = parseCrewArg(parsed.arg)
      if (!parsedCrew.ok) {
        host.notice(parsedCrew.notice)
        return 'handled'
      }
      await host.runTurn(formatCrewTurn(parsedCrew.preset, parsedCrew.goal))
      return 'handled'
    }
    case 'team-onboarding': {
      const scan = await scanTeamOnboarding({
        cwd: runtime.cwd,
        home: ravenclawHome(),
        store: runtime.store,
        mcp: runtime.config.mcp ?? { servers: [] },
        trust: trustOf(runtime),
      })
      await host.runTurn(formatOnboardingTurn(scan))
      return 'handled'
    }
    case 'skill':
      if (parsed.arg === undefined || parsed.arg.trim() === '') {
        host.notice('usage: /skill:<name>')
        return 'handled'
      }
      await host.runTurn(`Use the Skill tool to load "${parsed.arg.trim()}" and follow its instructions.`)
      return 'handled'
    case 'config':
      dispatchConfig(parsed.arg, host, runtime)
      return 'handled'
    case 'search':
      host.notice(
        searchNotice({
          store: runtime.store,
          ...(parsed.arg !== undefined ? { arg: parsed.arg } : {}),
          sessionId: runtime.engine.session.id,
        }),
      )
      return 'handled'
    case 'learn':
      await host.runTurn(LEARN_PROMPT)
      return 'handled'
    case 'title':
      if (parsed.arg === undefined || parsed.arg.trim() === '') {
        host.notice('usage: /title <name>')
        return 'handled'
      }
      await applySessionTitle(runtime.store, runtime.engine.session, parsed.arg.trim())
      host.notice(`title ${parsed.arg.trim()}`)
      return 'handled'
    case 'review':
      host.notice(await runSessionReview(runtime, parsed.arg ?? REVIEW_PROMPT))
      return 'handled'
    case 'mode': {
      if (parsed.arg === undefined) {
        host.notice('usage: /mode default|acceptEdits|plan|dontAsk')
        return 'handled'
      }
      const next = parsePermissionMode(parsed.arg)
      if (!next) {
        host.notice(`unknown mode: ${parsed.arg}`)
        return 'handled'
      }
      await runtime.engine.setPermissionMode(next)
      host.onModeChanged?.(next)
      host.notice(`mode ${next}`)
      return 'handled'
    }
    case 'play': {
      const arg = (parsed.arg ?? '').trim()
      if (arg !== '' && arg !== 'stop') {
        host.notice('usage: /play [stop]')
        return 'handled'
      }
      const sessionId = runtime.engine.session.id
      if (arg === 'stop') {
        host.notice(await stopSessionPlay(sessionId))
        return 'handled'
      }
      host.notice(
        await startSessionPlay(sessionId, runtime.engine.session.cwd, {
          ...(host.openPlay ? { open: host.openPlay } : {}),
        }),
      )
      return 'handled'
    }
    case 'branch':
      await dispatchBranch(parsed.arg, host, runtime)
      return 'handled'
    default:
      host.notice(`unknown command: /${parsed.name}`)
      return 'handled'
  }
}

async function dispatchBranch(arg: string | undefined, host: SlashHost, runtime: CliRuntime): Promise<void> {
  const parsed = parseBranchArg(arg)
  if (parsed.action === 'error') {
    host.notice('usage: /branch [n]')
    return
  }
  const loadMessages = runtime.store.loadMessages
  const listBranchNodes = runtime.store.listBranchNodes
  if (typeof loadMessages !== 'function' || typeof listBranchNodes !== 'function') {
    host.notice('branch unavailable')
    return
  }
  const sessionId = runtime.engine.session.id
  let path: Message[]
  try {
    path = (await loadMessages(sessionId)).filter((message) => !isRestoredNotes(message))
  } catch (error) {
    host.notice(error instanceof Error ? error.message : String(error))
    return
  }
  let nodes: SessionBranchNode[]
  try {
    nodes = await listBranchNodes(sessionId)
  } catch (error) {
    host.notice(error instanceof Error ? error.message : String(error))
    return
  }
  const pathIds = new Set(path.map((message) => message.id))
  const parentIds = new Set<string>()
  for (const node of nodes) {
    if (node.parentId !== null) parentIds.add(node.parentId)
  }
  const others: Message[] = []
  for (const node of nodes) {
    if (pathIds.has(node.message.id) || parentIds.has(node.message.id)) continue
    others.push(node.message)
  }
  if (parsed.action === 'list') {
    if (path.length === 0 && others.length === 0) {
      host.notice('nothing to branch')
      return
    }
    host.notice(formatBranchNotice(path, others))
    return
  }
  const n = parsed.n
  const length = path.length + others.length
  if (n > length) {
    host.notice(`no message ${n}`)
    return
  }
  const row = n <= path.length ? path[n - 1] : undefined
  const isPrompt = row?.role === 'user' && midTurnKind(row) === undefined
  if (isPrompt && n === 1) {
    host.notice('already at the start')
    return
  }
  let target: string
  if (isPrompt) {
    const prev = path[n - 2]
    if (prev === undefined) {
      host.notice(`no message ${n}`)
      return
    }
    target = prev.id
  } else if (row !== undefined) {
    target = row.id
  } else {
    const other = others[n - path.length - 1]
    if (other === undefined) {
      host.notice(`no message ${n}`)
      return
    }
    target = other.id
  }
  const leaf = path[path.length - 1]
  if (path.length > 0 && leaf !== undefined && target === leaf.id) {
    host.notice('already at this point')
    return
  }
  const result = await runtime.engine.branchAt(target)
  if (result.ok && 'messages' in result) {
    const last = result.messages[result.messages.length - 1]
    if (last === undefined) return
    host.notice(`branched at ${result.messages.length} ${last.role}`)
    host.onBranched?.(result.messages)
    return
  }
  host.notice(result.notice)
}

const CONFIG_INSTRUCTIONS_USAGE = 'usage: /config instructions claude|agents-fallback|both'

function formatInstructionFilesChooser(mode: InstructionFilesMode): string {
  return [
    `instructionFiles: ${mode}`,
    '  claude           CLAUDE.md only',
    '  agents-fallback  CLAUDE.md, else AGENTS.md in that directory',
    '  both             CLAUDE.md and AGENTS.md',
  ].join('\n')
}

function dispatchConfig(arg: string | undefined, host: SlashHost, runtime: CliRuntime): void {
  const trimmed = arg?.trim() ?? ''
  if (trimmed === '') {
    host.notice(
      runtime.config.home !== undefined
        ? formatPublicConfig({ home: runtime.config.home })
        : 'see raven config',
    )
    return
  }
  const parts = trimmed.split(/\s+/)
  if (parts[0] !== 'instructions') {
    host.notice(CONFIG_INSTRUCTIONS_USAGE)
    return
  }
  if (parts.length === 1) {
    host.notice(formatInstructionFilesChooser(runtime.config.instructionFiles ?? 'both'))
    return
  }
  if (parts.length !== 2 || !isInstructionFilesMode(parts[1] ?? '')) {
    host.notice(CONFIG_INSTRUCTIONS_USAGE)
    return
  }
  const mode = parts[1] as InstructionFilesMode
  const home = runtime.config.home
  if (home === undefined) {
    host.notice('no home directory')
    return
  }
  try {
    writeHomeInstructionFiles(home, mode)
  } catch {
    host.notice('failed to write config.yaml')
    return
  }
  runtime.config.instructionFiles = mode
  runtime.engine.setInstructionFiles(mode)
  runtime.engine.reloadSystem(
    buildSystemParts({
      cwd: runtime.cwd,
      trust: trustOf(runtime),
      permissionMode: runtime.engine.session.permissionMode,
      instructionFiles: mode,
    }),
  )
  host.notice(`instructionFiles: ${mode}`)
}

function trustOf(runtime: CliRuntime): ProjectTrust {
  return runtime.projectTrust ?? untrustedProject(runtime.cwd)
}

function reloadSystem(runtime: CliRuntime): void {
  runtime.engine.reloadSystem(
    buildSystemParts({
      cwd: runtime.cwd,
      trust: trustOf(runtime),
      permissionMode: runtime.engine.session.permissionMode,
      instructionFiles: runtime.config.instructionFiles ?? 'both',
    }),
  )
}

async function dispatchSkills(arg: string | undefined, host: SlashHost, runtime: CliRuntime): Promise<void> {
  const home = runtime.config.home
  const parsedSkills = parseSkillsSlashArg(arg)
  if (parsedSkills.action === 'error') {
    host.notice(parsedSkills.message)
    return
  }
  if (parsedSkills.action === 'list') {
    host.notice(formatSkillsList({ cwd: runtime.cwd, ...(home !== undefined ? { home } : {}) }))
    return
  }
  if (parsedSkills.action === 'prune') {
    host.notice(runSkillsPrune({ cwd: runtime.cwd, ...(home !== undefined ? { home } : {}) }))
    return
  }
  const skills = discoverSkills(runtime.cwd, home)
  const skill = skills.find((row) => row.name === parsedSkills.name)
  if (parsedSkills.action === 'show') {
    host.notice(skill ? formatSkillShow(skill.dir) : `unknown skill: ${parsedSkills.name}`)
    return
  }
  if (home === undefined) {
    host.notice('no home directory')
    return
  }
  setSkillDisabled(parsedSkills.name, parsedSkills.action === 'disable', home)
  reloadSystem(runtime)
  host.notice(`${parsedSkills.action}d ${parsedSkills.name}`)
}

async function dispatchCopy(host: SlashHost, runtime: CliRuntime): Promise<void> {
  try {
    const loaded = await runtime.store.loadSession(runtime.engine.session.id)
    const markdown = formatConversationMarkdown(
      loaded.messages.map((message) => ({
        role: message.role,
        text: message.blocks
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join(''),
      })),
    )
    const copied = copyConversationToClipboard(markdown)
    if (copied.method === 'osc52') host.writeOsc52?.(copied.text)
    host.notice(copied.ok ? 'copied conversation' : 'copy failed')
  } catch {
    host.notice('copy failed')
  }
}
