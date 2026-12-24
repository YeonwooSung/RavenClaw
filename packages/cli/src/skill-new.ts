import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { assertProjectPath, ravenclawHome, writeProjectFile } from '@ravenclaw/core'

export function parseSkillName(raw: string): string | undefined {
  const name = raw.trim()
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) return undefined
  return name
}

export function skillStarter(name: string): string {
  return `---
name: ${name}
description: Describe what this skill does.
---

# ${name}

When to use this skill, and what the agent should do.
`
}

export function createSkill(opts: {
  name: string
  cwd?: string
  home?: string
  project?: boolean
}): { path: string; created: boolean } | { error: string } {
  const name = parseSkillName(opts.name)
  if (name === undefined) {
    return { error: 'usage: raven skills new <name> [--project]  (name: a-z 0-9 _ -)' }
  }
  const cwd = opts.cwd ?? process.cwd()
  const home = opts.home ?? ravenclawHome()
  const root = opts.project ? join(cwd, '.ravenclaw', 'skills') : join(home, 'skills')
  const dir = join(root, name)
  const path = join(dir, 'SKILL.md')
  if (existsSync(path)) return { path, created: false }
  if (opts.project) {
    try {
      writeProjectFile(cwd, join('.ravenclaw', 'skills', name, 'SKILL.md'), skillStarter(name), 'create')
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  } else {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, skillStarter(name), 'utf8')
  }
  return { path, created: true }
}

export function deleteSkill(opts: {
  name: string
  cwd?: string
  home?: string
  project?: boolean
}): { path: string } | { error: string } {
  const name = parseSkillName(opts.name)
  if (name === undefined) {
    return { error: 'usage: raven skills rm <name> [--project]  (name: a-z 0-9 _ -)' }
  }
  const cwd = opts.cwd ?? process.cwd()
  const home = opts.home ?? ravenclawHome()
  const root = opts.project ? join(cwd, '.ravenclaw', 'skills') : join(home, 'skills')
  const dir = join(root, name)
  if (!existsSync(dir)) return { error: `skill not found: ${name}` }
  let rootReal: string
  let dirReal: string
  try {
    rootReal = realpathSync(root)
    dirReal = realpathSync(dir)
  } catch {
    return { error: `skill not found: ${name}` }
  }
  if (dirReal !== rootReal && !dirReal.startsWith(rootReal + sep)) {
    return { error: 'skill path escape' }
  }
  if (opts.project) {
    try {
      assertProjectPath(cwd, join('.ravenclaw', 'skills', name))
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }
  rmSync(dirReal, { recursive: true })
  return { path: join(dir, 'SKILL.md') }
}
