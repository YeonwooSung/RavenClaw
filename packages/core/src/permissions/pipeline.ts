import { join } from 'node:path'
import type { ExternalFile, PermissionDecision, PermissionRule } from '../types'
import { isPlanFilePath } from '../tools/plan-file'
import { runPermissionHooks } from './hooks'
import { isInTreePath, isMutatingTool } from './modes'
import { ruleMatches } from './rules'
import { safetyCheck, writesProtectedConfig } from './safety'
import type { DecidePermissionOpts, PermissionRuleSet } from './types'

export type { DecidePermissionOpts, PermissionRuleSet } from './types'

const SCOPES = ['session', 'user', 'project'] as const

export async function decidePermission(opts: DecidePermissionOpts): Promise<PermissionDecision> {
  const denyRule = firstMatch(opts.rules, 'deny', opts.name, opts.input)
  if (denyRule) {
    return { behavior: 'deny', reason: 'rule', message: `denied by ${denyRule.scope} rule` }
  }
  if (opts.mode === 'dontAsk' && opts.name === 'AskUser') {
    return { behavior: 'deny', reason: 'mode', message: 'dontAsk mode does not allow questions' }
  }

  const checked = await opts.tool.checkPermissions(opts.input, opts.ctx)
  if (checked.behavior === 'deny') return checked

  const safety = safetyCheck(opts.name, opts.input, opts.ctx.turn.cwd)
  if (safety) return safety

  let leftover: PermissionDecision = checked
  if (opts.hooks) {
    const hooked = await runPermissionHooks(opts.hooks, { name: opts.name, input: opts.input })
    if (hooked?.behavior === 'deny') return hooked
    if (hooked?.behavior === 'allow' && leftover.behavior === 'ask' && !leftover.externalFiles) leftover = hooked
  }

  if (
    opts.mode === 'plan' &&
    opts.name !== 'ExitPlanMode' &&
    isMutatingTool(opts.name, opts.input, opts.tool) &&
    !isPlanFileMutation(opts.name, opts.input, opts.ctx.turn.cwd)
  ) {
    return {
      behavior: 'deny',
      reason: 'mode',
      message: 'plan mode: mutating tools are denied until ExitPlanMode',
    }
  }

  // Uses the tool's own decision: hooks, allow rules and modes must not approve these writes.
  if (writesProtectedConfig(opts.name, opts.input, opts.ctx.turn)) {
    if (opts.mode === 'dontAsk') {
      return { behavior: 'deny', reason: 'mode', message: 'changing RavenClaw configuration requires explicit approval' }
    }
    const message = checked.behavior === 'ask' ? checked.message : 'Write this file?'
    return {
      behavior: 'ask',
      message: `${message} This changes RavenClaw configuration that can grant permissions or run code.`,
      externalFiles: checked.externalFiles ?? [],
    }
  }

  if (leftover.behavior === 'ask' && leftover.externalFiles) {
    if (opts.mode !== 'dontAsk') return leftover
    if (opts.ctx.turn.interactiveDontAsk) {
      for (const { path, target } of leftover.externalFiles) {
        const externalDeny = firstMatch(opts.rules, 'deny', opts.name, { path })
          ?? firstMatch(opts.rules, 'deny', opts.name, { path: target })
        if (externalDeny) {
          return { behavior: 'deny', reason: 'rule', message: `denied by ${externalDeny.scope} rule` }
        }
      }
      return { behavior: 'allow', reason: 'mode', externalFiles: leftover.externalFiles }
    }
    return { behavior: 'deny', reason: 'mode', message: 'external file access requires explicit approval' }
  }

  if (leftover.behavior === 'ask') {
    const allow = firstMatch(opts.rules, 'allow', opts.name, opts.input)
    if (allow) leftover = { behavior: 'allow', reason: 'rule' }
  }

  if (leftover.behavior !== 'ask') return leftover

  if (
    opts.mode === 'acceptEdits' &&
    isAcceptEditsPromote(
      opts.name,
      opts.input,
      opts.ctx.turn.cwd,
      opts.ctx.turn.additionalDirectories,
      opts.ctx.turn.projectCwd,
    )
  ) {
    return { behavior: 'allow', reason: 'mode' }
  }
  if (opts.mode === 'dontAsk' && opts.name !== 'ExitPlanMode') {
    if (opts.name === 'Fetch') {
      return { behavior: 'deny', reason: 'mode', message: leftover.message }
    }
    if (opts.tool.isReadOnly(opts.input)) return { behavior: 'allow', reason: 'mode' }
    if (
      isAcceptEditsPromote(
        opts.name,
        opts.input,
        opts.ctx.turn.cwd,
        opts.ctx.turn.additionalDirectories,
        opts.ctx.turn.projectCwd,
      )
    ) {
      return { behavior: 'allow', reason: 'mode' }
    }
    return { behavior: 'deny', reason: 'mode', message: leftover.message }
  }
  return leftover
}

export function verifyExternalFileApproval(decision: PermissionDecision, approved: readonly ExternalFile[]): void {
  if (decision.behavior === 'deny') throw new Error(decision.message)
  const files = decision.externalFiles ?? []
  if (files.length !== approved.length || !approved.every((file) =>
    files.some((other) => file.path === other.path && file.target === other.target))) {
    throw new Error('external file target changed; request approval again')
  }
}

function isAcceptEditsPromote(
  name: string,
  input: unknown,
  cwd: string,
  extraRoots?: string[],
  projectCwd?: string,
): boolean {
  if (name === 'ApplyPatch') {
    const paths = applyPatchPaths(input)
    if (paths === undefined) return false
    return paths.every((path) => isInTreePath(cwd, path, extraRoots))
  }
  if (name === 'Memory') {
    if (!input || typeof input !== 'object') return false
    const target = (input as { target?: unknown }).target
    if (target !== 'agent' && target !== 'user') return false
    const root = projectCwd ?? cwd
    const file = target === 'agent' ? 'MEMORY.md' : 'USER.md'
    return isInTreePath(cwd, join(root, '.ravenclaw', file), extraRoots)
  }
  if (name !== 'Edit' && name !== 'Write') return false
  if (!input || typeof input !== 'object') return false
  const path = (input as { path?: unknown }).path
  if (typeof path !== 'string' || path.length === 0) return false
  return isInTreePath(cwd, path, extraRoots)
}

/** Every operation must have a path; mixed or empty patches are not promoted. */
function applyPatchPaths(input: unknown): string[] | undefined {
  if (!input || typeof input !== 'object') return undefined
  const operations = (input as { operations?: unknown }).operations
  if (!Array.isArray(operations) || operations.length === 0) return undefined
  const paths: string[] = []
  for (const operation of operations) {
    if (!operation || typeof operation !== 'object') return undefined
    const path = (operation as { path?: unknown }).path
    if (typeof path !== 'string' || path.length === 0) return undefined
    paths.push(path)
  }
  return paths
}

/** Plan-mode one-path exception: Edit/Write of cwd/.ravenclaw/plan.md only. */
export function isPlanFileMutation(name: string, input: unknown, cwd: string): boolean {
  if (name !== 'Edit' && name !== 'Write') return false
  if (!input || typeof input !== 'object') return false
  const path = (input as { path?: unknown }).path
  if (typeof path !== 'string' || path.length === 0) return false
  return isPlanFilePath(cwd, path)
}

function firstMatch(
  rules: PermissionRuleSet,
  behavior: 'allow' | 'deny',
  name: string,
  input: unknown,
): { rule: PermissionRule; scope: (typeof SCOPES)[number] } | undefined {
  for (const scope of SCOPES) {
    for (const rule of rules[scope]) {
      if (rule.behavior === behavior && ruleMatches(rule, name, input)) {
        return { rule, scope }
      }
    }
  }
  return undefined
}
