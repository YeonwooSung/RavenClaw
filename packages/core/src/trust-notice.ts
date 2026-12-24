import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { unusualGitSetup, unusualHooks } from './git-guard'
import { hasProjectHooks } from './hooks/lifecycle'
import { loadLspConfig } from './lsp/client'
import { hasProjectAllowRules } from './permissions/rules'
import { hasProjectPlugins } from './plugins/load'
import { safeNames, safeText } from './safe-text'
import { projectRoot, type ProjectTrust } from './trust'

/** What only takes effect in a trusted project, safe to print. Empty when nothing in `cwd` would. */
export function trustGatedFiles(cwd: string, home: string): string[] {
  const files: string[] = []
  // In the home directory `.ravenclaw` is the user's own configuration, which always applies.
  if (!isSameDir(join(cwd, '.ravenclaw'), home)) {
    if (hasProjectHooks(cwd)) files.push('.ravenclaw/hooks.json')
    if (loadLspConfig(cwd, { root: projectRoot(cwd), trusted: true })) files.push('.ravenclaw/lsp.json')
    if (hasProjectAllowRules(cwd)) files.push('.ravenclaw/permissions.json (allow rules)')
    if (hasProjectPlugins(cwd)) files.push('.ravenclaw/plugins/')
  }
  const unusual = unusualGitSetup(cwd)
  if (unusual.length > 0) files.push(`git status and worktrees (git setup: ${safeNames(unusual)})`)
  const hooks = unusualHooks(cwd)
  if (hooks.length > 0) files.push(`git commands without a question (${safeNames(hooks)})`)
  return files
}

/** What a host shows when it opens a session in a project that is not trusted. */
export function untrustedProjectNotice(cwd: string, trust: ProjectTrust, home: string): string | undefined {
  if (trust.trusted) return undefined
  const files = trustGatedFiles(cwd, home)
  if (files.length === 0) return undefined
  return `${safeText(trust.root)} is not trusted, so these stay off: ${files.join(', ')}. ` +
    'They can run commands or grant permissions. If you trust the project, run `raven trust` in that folder and start a new session.'
}

function isSameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}
