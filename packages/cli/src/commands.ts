import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { OnboardingScan } from '@ravenclaw/core'

export interface SlashCommandSpec {
  name: string
  aliases?: readonly string[]
  usage: string
  summary: string
}

export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  {
    name: 'resume',
    usage: '/resume [id]',
    summary: 'restore a session; next message is a new turn (tools are not re-run)',
  },
  { name: 'compact', usage: '/compact', summary: 'compact the conversation' },
  { name: 'cost', usage: '/cost', summary: 'token and USD estimate' },
  { name: 'search', usage: '/search <q>', summary: 'search this session (or /search --all q)' },
  { name: 'mode', usage: '/mode [mode]', summary: 'choose or set a permission mode' },
  { name: 'theme', usage: '/theme [dark|light|off]', summary: 'choose a syntax highlighting theme' },
  { name: 'learn', usage: '/learn', summary: 'write a skill from this session' },
  { name: 'review', usage: '/review', summary: 'append a read-only review to .ravenclaw/MEMORY.md' },
  { name: 'title', usage: '/title <name>', summary: "set this session's title" },
  { name: 'stop', aliases: ['cancel'], usage: '/stop', summary: 'abort the current turn (alias /cancel)' },
  { name: 'clear', aliases: ['new'], usage: '/clear', summary: 'wipe this session conversation; keep the id (alias /new)' },
  {
    name: 'model',
    usage: '/model [id]',
    summary: "show or set this session's model for the next turn (reloads profile)",
  },
  { name: 'permissions', usage: '/permissions', summary: 'list extra permission rule files' },
  { name: 'tasks', usage: '/tasks [kill <id>|steer <id> <text>]', summary: 'list, stop, or steer background tasks' },
  { name: 'subagents', usage: '/subagents', summary: 'inspect live subagents in Ink' },
  { name: 'logs', usage: '/logs', summary: 'toggle Bash logs and task status in Ink' },
  { name: 'terminal', usage: '/terminal [close]', summary: 'toggle or close the interactive shell pane in Ink' },
  { name: 'undo', usage: '/undo', summary: 'restore files from the last edit checkpoint' },
  { name: 'rewind', usage: '/rewind', summary: 'undo last turn files and drop that conversation turn' },
  { name: 'branch', usage: '/branch [n]', summary: 'list this path, or branch at a numbered message' },
  {
    name: 'diff',
    usage: '/diff [n|close]',
    summary: 'open git diff; job sessions show base...HEAD ∪ dirty',
  },
  { name: 'job', usage: '/job [name] | /job commit on|off', summary: 'enter a named raven/* job worktree; flip opt-in turn-end commit' },
  { name: 'pr', usage: '/pr [title]', summary: 'open or update a draft PR from the session shadow branch' },
  { name: 'steer', usage: '/steer <text>', summary: 'inject text into the live turn (next tool round)' },
  {
    name: 'add-dir',
    usage: '/add-dir <path>',
    summary: 'print how to add an extra root (AddDir tool or --add-dir; this slash does not add one)',
  },
  {
    name: 'effort',
    usage: '/effort [low|medium|high|max]',
    summary: 'print a thinking-effort hint (does not persist; use --effort)',
  },
  { name: 'agents', usage: '/agents', summary: 'list built-in and disk agents' },
  { name: 'hooks', usage: '/hooks', summary: 'list lifecycle hook events from hooks.json' },
  { name: 'reload', usage: '/reload', summary: 'reload skills on the next turn' },
  { name: 'mcp', usage: '/mcp', summary: 'show configured MCP servers' },
  { name: 'skills', usage: '/skills [show|disable|enable <name>|prune]', summary: 'list, show, disable, or prune skills' },
  { name: 'loop', usage: '/loop [stop|<n> <prompt>]', summary: 'repeat a prompt n times (max 20)' },
  { name: 'cron', usage: '/cron [add|rm|on|off]', summary: 'list or edit local scheduled jobs' },
  { name: 'queue', usage: '/queue [edit n [text]|drop n|clear]', summary: 'list, edit, or drop queued prompts' },
  {
    name: 'follow',
    usage: '/follow [text|clear]',
    summary: 'set, show, or clear the one-slot next-turn follow-up',
  },
  {
    name: 'retry',
    usage: '/retry [text]',
    summary: 'rewind last user turn; no arg restores text to composer, arg resubmits',
  },
  { name: 'copy', usage: '/copy', summary: 'copy this conversation as markdown' },
  { name: 'interview', usage: '/interview', summary: 'ask clarifying questions before implementing' },
  {
    name: 'team-onboarding',
    aliases: ['onboard'],
    usage: '/team-onboarding',
    summary: 'walk a new teammate through this workspace',
  },
  { name: 'crew', usage: '/crew [<preset> <goal>]', summary: 'list presets, or start one frozen crew turn' },
  { name: 'play', usage: '/play [stop]', summary: 'serve the web game on 127.0.0.1 and open the OS browser' },
  { name: 'bash', usage: '/bash <cmd>', summary: 'run a local shell command (also !cmd)' },
  { name: 'skill', usage: '/skill:<name>', summary: 'invoke a skill by name' },
  { name: 'config', usage: '/config [instructions [claude|agents-fallback|both]]', summary: 'show resolved config; set instruction file mode' },
  { name: 'context', usage: '/context', summary: 'show compact generation and message count' },
  { name: 'help', aliases: ['?'], usage: '/help', summary: 'this list' },
  { name: 'quit', usage: '/quit', summary: 'exit' },
]

const CANONICAL_NAME = new Map<string, string>()
for (const command of SLASH_COMMANDS) {
  CANONICAL_NAME.set(command.name, command.name)
  for (const alias of command.aliases ?? []) {
    CANONICAL_NAME.set(alias, command.name)
  }
}

export const SLASH_HELP = formatSlashHelp(SLASH_COMMANDS)

export const REVIEW_PROMPT =
  'Summarize durable lessons from this session as short bullets. No tools. No secrets.'

export const LEARN_PROMPT = [
  'Write a new skill that captures the reusable procedure we just figured out.',
  'Create SKILL.md under .ravenclaw/skills/<name>/ (this project) or ~/.ravenclaw/skills/<name>/ (user).',
  'Front matter must include a name and a description of at most 60 characters (the skill index clips at 60).',
  'The body is steps plus pointers. Put long scripts and templates in references/ next to SKILL.md.',
  'Do not retype a script that already exists in the repo; link it.',
  'Do not add a core tool — just write the skill files.',
].join(' ')

export const INTERVIEW_PROMPT =
  'Interview me before writing code. Use AskUser for multiple-choice questions (at least two options each). Ask only what you need to pin down the spec, then summarize the spec and wait.'

export const ONBOARDING_PROMPT = [
  'Walk this human through onboarding for this RavenClaw workspace.',
  'Use only the JSON facts in the following scan. Do not invent rules, skills, MCP servers, or git remotes.',
  'Structure the reply as: (1) usage context using the scan.usage.label, (2) setup checklist with done/missing from the scan, (3) team information quoted only from projectFiles — if those files were not read, say so and do not fabricate tips.',
  'Greet using scan.teamName.',
  'If askUserHost is true, use AskUser for at most one missing item at a time. If they decline, skip it.',
  'If askUserHost is false, print the guide and stop. Do not run install commands in dontAsk/headless.',
  'Do not write ONBOARDING.md unless the human explicitly asks.',
].join(' ')

export function formatOnboardingTurn(scan: OnboardingScan): string {
  return `${ONBOARDING_PROMPT}\n\nscan:\n\`\`\`json\n${JSON.stringify(scan)}\n\`\`\``
}

export const CREW_PRESETS = ['review', 'research', 'implement'] as const
export type CrewPreset = (typeof CREW_PRESETS)[number]

export const CREW_LIST_NOTICE = [
  'crew presets: review, research, implement',
  'usage: /crew <preset> <goal>',
].join('\n')

export function parseCrewArg(arg: string | undefined):
  | { ok: false; notice: string }
  | { ok: true; preset: CrewPreset; goal: string } {
  const trimmed = arg?.trim() ?? ''
  if (trimmed === '') return { ok: false, notice: CREW_LIST_NOTICE }
  const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed)
  const preset = (match?.[1] ?? '').toLowerCase()
  const goal = match?.[2] ?? ''
  if (!(CREW_PRESETS as readonly string[]).includes(preset)) {
    return { ok: false, notice: `unknown crew preset: ${preset}` }
  }
  if (goal === '') return { ok: false, notice: `usage: /crew ${preset} <goal>` }
  return { ok: true, preset: preset as CrewPreset, goal }
}

function crewBody(lines: readonly string[]): string {
  return lines.join('\n')
}

export const CREW_SHARED = crewBody([
  'Call the Agent tool. /crew does not spawn agents.',
  'You are the root. You still do the work. Do not only delegate.',
  'Do not tell a child to call Agent. Copy that rule into every child prompt.',
  'Do not set run_in_background.',
  'Do not set isolation.',
  'At most 6 children in one agents[] batch.',
  'The next wave is a later Agent call in this same turn.',
  'command-runner is not in this preset.',
  'Do not call a disk agent unless the user named that agent.',
  'If Agent returns an error, report that result and stop. Do not retry.',
  "If the tool result contains Agent failed:, Subagent ', Unknown subagent:, aborted:, or permission_denied:, report that result and stop. Do not retry.",
])

export const CREW_PRESET_TEXT: Record<CrewPreset, string> = {
  review: crewBody([
    'Preset: review. Read-only.',
    'Wave 1 is one file-finder. No agents[].',
    'You may Read and Grep.',
    'Do not Edit, Write, ApplyPatch, or mutate with Bash.',
    'Wave 2 is one reviewer given the findings.',
    'Do not assign the reviewer Edit, Write, ApplyPatch, or Bash.',
    'No implement follow-up.',
    'Then answer and stop.',
  ]),
  research: crewBody([
    'Preset: research. Default no repo writes.',
    'If the goal refers to this repository, wave 1 is one agents[] batch with researcher-web and file-finder.',
    'Otherwise wave 1 is researcher-web only. No agents[].',
    'No reviewer unless the goal asks for critique.',
    'You synthesize the answer.',
    'Then answer and stop.',
  ]),
  implement: crewBody([
    'Preset: implement.',
    'You may inspect first.',
    'Wave 1 is agents[] of general, 1 through 6, each prompt listing exclusive paths.',
    'Unsplittable work is one general.',
    'Wave 2 is one reviewer on the summary you collected.',
    'Do not assign the reviewer Edit, Write, ApplyPatch, or Bash.',
    'At most one fix-up wave after that, by you or one general. No agents[].',
    'Then answer and stop. No standing crew.',
  ]),
}

export function formatCrewTurn(preset: CrewPreset, goal: string): string {
  return `${CREW_SHARED}\n${CREW_PRESET_TEXT[preset]}\nGoal:\n${goal}`
}

export const TASKS_NOTICE = 'no background tasks'
export const UNDO_NOTHING_NOTICE = 'nothing to undo'
export const RELOAD_NOTICE = 'skills reloaded'
export const NO_EXTRA_RULES_NOTICE = 'no extra rules'

export type SlashResult =
  | { type: 'command'; name: string; arg?: string }
  | { type: 'prompt'; text: string }

export function handleSlashCommand(line: string): SlashResult {
  const trimmed = line.trim()
  if (!trimmed.startsWith('/')) return { type: 'prompt', text: trimmed }

  const match = /^\/(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed)
  if (!match || !match[1]) return { type: 'prompt', text: trimmed }

  const raw = match[1].toLowerCase()
  if (raw.startsWith('skill:')) {
    const skillName = raw.slice('skill:'.length)
    const rest = match[2] !== undefined && match[2] !== '' ? ` ${match[2]}` : ''
    const result: SlashResult = { type: 'command', name: 'skill' }
    if (skillName !== '' || rest !== '') result.arg = `${skillName}${rest}`.trim()
    return result
  }
  const result: SlashResult = { type: 'command', name: CANONICAL_NAME.get(raw) ?? raw }
  if (match[2] !== undefined && match[2] !== '') result.arg = match[2]
  return result
}

export function formatContextNotice(compactGeneration: number, messageCount: number): string {
  return `compact ${compactGeneration}  messages ${messageCount}`
}

export function formatPermissionsNotice(opts: {
  home: string
  cwd: string
  trusted: boolean
  sessionRuleCount: number
}): string {
  const lines: string[] = []
  const userPath = join(opts.home, 'permissions.json')
  const projectPath = join(opts.cwd, '.ravenclaw', 'permissions.json')
  if (existsSync(userPath)) lines.push(userPath)
  if (existsSync(projectPath)) {
    lines.push(opts.trusted ? projectPath : `${projectPath}  (deny rules only: the project is not trusted)`)
  }
  if (opts.sessionRuleCount > 0) lines.push(`session  ${opts.sessionRuleCount} rules`)
  return lines.length === 0 ? NO_EXTRA_RULES_NOTICE : lines.join('\n')
}

function formatSlashHelp(commands: readonly SlashCommandSpec[]): string {
  const width = commands.reduce((max, command) => Math.max(max, command.usage.length), 0)
  return commands.map((command) => `${command.usage.padEnd(width)}  ${command.summary}`).join('\n')
}
