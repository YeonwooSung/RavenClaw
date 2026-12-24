import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import type { PermissionMode, SystemPart } from '../types'
import { inertGitOptions } from '../git-guard'
import { discoverSkills } from '../tools/skill'
import { loadCodingPosture } from './coding-posture'
import { loadProjectFileTree } from './file-tree'
import { loadMemorySnapshot } from './memory'
import { loadProjectFiles } from './project-files'

const PERMISSION_MODE_LINE = /^Current permission mode: \S+$/m

const SKILL_DESC_MAX = 60

export interface PromptBuildInput {
  cwd: string
  permissionMode: PermissionMode
  locale?: string
  skills?: Array<{ name: string; description: string; disabled?: boolean }>
  git?: { branch: string; head: string; dirty: boolean } | null
  /** Optional preloaded project text (tests). If omitted, load from cwd walk. */
  projectFilesText?: string
  instructionFiles?: import('../config').InstructionFilesMode
  bare?: boolean
  effort?: string
}

export function buildSystemParts(input: PromptBuildInput): SystemPart[] {
  const projectText =
    input.projectFilesText !== undefined
      ? input.projectFilesText
      : loadProjectFiles(input.cwd, input.instructionFiles ?? 'both')
  const memoryText = input.bare === true ? '' : loadMemorySnapshot(input.cwd)
  const fileTree = loadProjectFileTree(input.cwd)
  const git = resolveGit(input)
  const posture = loadCodingPosture(input.cwd)
  return [
    { tier: 'stable', text: buildStablePrompt(), cacheBreakpoint: true },
    {
      tier: 'context',
      text: buildContextPrompt(projectText, git, memoryText, fileTree, posture),
      cacheBreakpoint: true,
    },
    { tier: 'volatile', text: buildVolatilePrompt(input) },
  ]
}

export function buildStablePrompt(): string {
  return [
    'RavenClaw is a coding agent. It uses tools to read, edit, and run commands in the workspace.',
    '',
    'Use tools to inspect and change the workspace instead of guessing. Read a file before editing it. Treat tool results as the source of truth.',
    '',
    'Permission modes control when RavenClaw asks before a tool runs:',
    '- default: ask before workspace changes and before commands that are not clearly read-only (ls/echo/pwd and git status/log/diff may proceed).',
    '- acceptEdits: in-workspace file edits may proceed without asking; other leftover asks still prompt.',
    '- plan: mutating tools are denied. Write a plan in text until plan mode ends.',
    '- dontAsk: in-workspace Edit/Write/ApplyPatch and read-only tools other than Fetch and AskUser can proceed. Other leftover asks are denied. The local terminal UI also allows supported external file operations. If missing information blocks the task, explain what is missing in your final response.',
  ].join('\n')
}

export function applyPermissionMode(parts: SystemPart[], mode: PermissionMode): SystemPart[] {
  const line = `Current permission mode: ${mode}`
  return parts.map((part) => {
    if (part.tier !== 'volatile') return part
    const text = PERMISSION_MODE_LINE.test(part.text)
      ? part.text.replace(PERMISSION_MODE_LINE, line)
      : part.text.length === 0
        ? line
        : `${line}\n${part.text}`
    return text === part.text ? part : { ...part, text }
  })
}

function buildContextPrompt(
  projectText: string,
  git: { branch: string; head: string; dirty: boolean } | null,
  memoryText: string,
  fileTree: string,
  posture: string,
): string {
  const lines = ['Project instructions:']
  if (projectText.length > 0) {
    lines.push(projectText)
  }
  if (fileTree.length > 0) {
    if (lines.length > 1) lines.push('')
    lines.push('Project files:')
    lines.push(fileTree)
  }
  if (memoryText.length > 0) {
    if (lines.length > 1) lines.push('')
    lines.push(memoryText)
  }
  if (git !== null) {
    if (lines.length > 1) lines.push('')
    lines.push('Git snapshot:')
    lines.push(`branch: ${git.branch}`)
    lines.push(`HEAD: ${git.head}`)
    lines.push(`dirty: ${git.dirty ? 'true' : 'false'}`)
  }
  if (posture.length > 0) {
    if (lines.length > 1) lines.push('')
    lines.push('Coding posture:')
    lines.push(posture)
  }
  return lines.join('\n')
}

function buildVolatilePrompt(input: PromptBuildInput): string {
  const lines = [`cwd: ${input.cwd}`, `Current permission mode: ${input.permissionMode}`]
  if (input.locale !== undefined) {
    lines.push(`locale: ${input.locale}`)
  }
  if (input.effort !== undefined && input.effort !== '') {
    lines.push(`thinking effort: ${input.effort}`)
  }
  lines.push('')
  const skills = (input.skills !== undefined ? input.skills : discoverSkills(input.cwd)).filter(
    (skill) => skill.disabled !== true,
  )
  if (skills.length === 0) {
    lines.push('Skills: none')
  } else {
    lines.push('Skills:')
    for (const skill of skills) {
      lines.push(`- ${skill.name}: ${clipSkillDescription(skill.description)}`)
    }
  }
  return lines.join('\n')
}

function clipSkillDescription(description: string): string {
  return description.length <= SKILL_DESC_MAX ? description : description.slice(0, SKILL_DESC_MAX)
}

function resolveGit(
  input: PromptBuildInput,
): { branch: string; head: string; dirty: boolean } | null {
  if (input.git === null) return null
  if (input.git !== undefined) return input.git
  return tryGitSnapshot(input.cwd)
}

function tryGitSnapshot(cwd: string): { branch: string; head: string; dirty: boolean } | null {
  try {
    const opts: ExecFileSyncOptionsWithStringEncoding = {
      cwd,
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], opts).trim()
    const head = execFileSync('git', ['rev-parse', 'HEAD'], opts).trim()
    // Runs before anyone trusted the project, so it must not run the repository's commands.
    const status = execFileSync('git', [...inertGitOptions(cwd), 'status', '--porcelain', '--ignore-submodules=all'], opts)
    return { branch, head, dirty: status.trim().length > 0 }
  } catch {
    return null
  }
}
