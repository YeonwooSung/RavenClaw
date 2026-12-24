import { readFile } from 'node:fs/promises'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PermissionRule, PermissionScope, SessionStore } from '../types'
import { ravenclawHome } from '../home'
import { assertProjectPath, makeProjectDir } from '../project-state'
import { withFileLock, writeFileAtomic } from '../state-file'
import type { ProjectTrust } from '../trust'
import type { PermissionRuleSet } from './types'

const LOCK_WAIT_MS = 8_000

/** `allow` rules the user saved for projects that are not trusted, by project root. */
export const PROJECT_RULES_FILE = 'project-permissions.json'

/**
 * The project's own file can only deny while the project is not trusted. What the user allowed there
 * is in RAVENCLAW_HOME and always applies.
 */
export async function loadPermissionRules(opts: {
  cwd: string
  trust: ProjectTrust
  store?: SessionStore
  sessionId?: string
}): Promise<PermissionRuleSet> {
  const [session, user, project, saved] = await Promise.all([
    opts.store && opts.sessionId !== undefined
      ? opts.store.listPermissionRules(opts.sessionId)
      : Promise.resolve([] as PermissionRule[]),
    readRuleFile(userRulesPath(), ''),
    readRuleFile(projectRulesPath(opts.cwd), ''),
    readSavedProjectRules(opts.trust.root),
  ])
  const own = opts.trust.trusted ? project : project.filter((rule) => rule.behavior !== 'allow')
  return { session, user, project: [...own, ...saved] }
}

/** Whether the project's own permissions.json allows anything. */
export function hasProjectAllowRules(cwd: string): boolean {
  try {
    return asFileRules(JSON.parse(readFileSync(projectRulesPath(cwd), 'utf8')), '').some((rule) => rule.behavior === 'allow')
  } catch {
    return false
  }
}

export function appendPermissionRule(
  set: PermissionRuleSet,
  rule: PermissionRule,
  scope: PermissionScope,
): PermissionRuleSet {
  if (scope === 'session') return { ...set, session: [...set.session, rule] }
  if (scope === 'user') return { ...set, user: [...set.user, rule] }
  return { ...set, project: [...set.project, rule] }
}

export async function persistAllowAlways(opts: {
  store: SessionStore
  sessionId: string
  cwd: string
  trust: ProjectTrust
  scope: PermissionScope
  tool: string
  spec?: unknown
}): Promise<PermissionRule> {
  const rule: PermissionRule = {
    id: crypto.randomUUID(),
    sessionId: opts.scope === 'session' ? opts.sessionId : '',
    tool: opts.tool,
    spec: opts.spec ?? {},
    behavior: 'allow',
  }
  if (opts.scope === 'session') {
    const existing = await opts.store.listPermissionRules(opts.sessionId)
    rule.sessionId = opts.sessionId
    await opts.store.setPermissionRules(opts.sessionId, [...existing, rule])
    return rule
  }
  if (opts.scope === 'project' && !opts.trust.trusted) {
    saveProjectRule(opts.trust.root, rule)
    return rule
  }
  const isProject = opts.scope === 'project'
  if (isProject) makeProjectDir(opts.cwd, '.ravenclaw')
  const path = isProject ? assertProjectPath(opts.cwd, join('.ravenclaw', 'permissions.json')) : userRulesPath()
  updateRuleFile(path, undefined, (saved = []) => {
    if (!Array.isArray(saved)) throw damaged(path)
    return [...saved, toFileRule(rule)]
  })
  return rule
}

export function ruleMatches(rule: PermissionRule, name: string, input: unknown): boolean {
  if (rule.tool !== '*' && rule.tool !== name) return false
  const spec = specPrefix(rule.spec)
  if (spec === undefined) return true
  const target = commandOrPath(input)
  if (target === undefined) return true
  return target === spec || target.startsWith(spec)
}

export function commandOrPath(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const rec = input as { path?: unknown; command?: unknown }
  if (typeof rec.path === 'string') return rec.path
  if (typeof rec.command === 'string') return rec.command
  return undefined
}

function specPrefix(spec: unknown): string | undefined {
  if (spec === undefined || spec === null || spec === '' || spec === '*') return undefined
  if (typeof spec === 'string') return spec
  if (typeof spec === 'object' && !Array.isArray(spec)) {
    const rec = spec as { path?: unknown; command?: unknown; prefix?: unknown }
    if (typeof rec.path === 'string') return rec.path
    if (typeof rec.command === 'string') return rec.command
    if (typeof rec.prefix === 'string') return rec.prefix
    if (Object.keys(rec).length === 0) return undefined
  }
  return undefined
}

function projectRulesPath(cwd: string): string {
  return join(cwd, '.ravenclaw', 'permissions.json')
}

function userRulesPath(): string {
  return join(ravenclawHome(), 'permissions.json')
}

async function readRuleFile(path: string, sessionId: string): Promise<PermissionRule[]> {
  return asFileRules(await readJson(path), sessionId)
}

function asFileRules(parsed: unknown, sessionId: string): PermissionRule[] {
  if (!Array.isArray(parsed)) return []
  return parsed.flatMap((item) => asFileRule(item, sessionId) ?? [])
}

async function readSavedProjectRules(root: string): Promise<PermissionRule[]> {
  const saved = await readJson(join(ravenclawHome(), PROJECT_RULES_FILE))
  return isRecord(saved) && Object.hasOwn(saved, root) ? asFileRules(saved[root], '') : []
}

function saveProjectRule(root: string, rule: PermissionRule): void {
  const path = join(ravenclawHome(), PROJECT_RULES_FILE)
  updateRuleFile(path, 0o600, (saved = {}) => {
    if (!isRecord(saved)) throw damaged(path)
    const rules = Object.hasOwn(saved, root) ? saved[root] : []
    if (!Array.isArray(rules)) throw damaged(path)
    return { ...saved, [root]: [...rules, toFileRule(rule)] }
  })
}

/** Reads the file again under a lock, because two sessions may save a rule at once. */
function updateRuleFile(path: string, mode: number | undefined, change: (saved: unknown) => unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  withFileLock('permission rules', `${path}.lock`, LOCK_WAIT_MS, () => {
    let saved: unknown
    try {
      saved = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      if (!isNotFound(error)) throw error instanceof SyntaxError ? damaged(path) : error
    }
    writeFileAtomic(path, `${JSON.stringify(change(saved), null, 2)}\n`, mode)
  })
}

/** Writing the file again would drop the rules in it, `deny` rules too. */
function damaged(path: string): Error {
  return new Error(`${path} is not a valid rules file, so the rule was not saved. Fix it or delete it.`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Undefined when the file is missing or is not JSON. */
async function readJson(path: string): Promise<unknown> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

function toFileRule({ id, tool, spec, behavior }: PermissionRule): Omit<PermissionRule, 'sessionId'> {
  return { id, tool, spec, behavior }
}

function asFileRule(item: unknown, sessionId: string): PermissionRule | undefined {
  if (!item || typeof item !== 'object') return undefined
  const rec = item as { id?: unknown; tool?: unknown; spec?: unknown; behavior?: unknown }
  if (typeof rec.tool !== 'string' || rec.tool.length === 0) return undefined
  if (rec.behavior !== 'allow' && rec.behavior !== 'deny' && rec.behavior !== 'ask') {
    return undefined
  }
  return {
    id: typeof rec.id === 'string' && rec.id.length > 0 ? rec.id : crypto.randomUUID(),
    sessionId,
    tool: rec.tool,
    spec: rec.spec ?? {},
    behavior: rec.behavior,
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === 'ENOENT'
  )
}
