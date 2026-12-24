import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { repositoryGitCommands } from './git-guard'
import { hasProjectHooks } from './hooks/lifecycle'
import { loadLspConfig } from './lsp/client'
import { hasProjectAllowRules } from './permissions/rules'
import { hasProjectPlugins } from './plugins/load'
import { projectRoot, type ProjectTrust } from './trust'

/** The files in `cwd` that only take effect in a trusted project. Empty when they would do nothing. */
export function trustGatedFiles(cwd: string, home: string): string[] {
  const files: string[] = []
  // In the home directory `.ravenclaw` is the user's own configuration, which always applies.
  if (!isSameDir(join(cwd, '.ravenclaw'), home)) {
    if (hasProjectHooks(cwd)) files.push('.ravenclaw/hooks.json')
    if (loadLspConfig(cwd, { root: projectRoot(cwd), trusted: true })) files.push('.ravenclaw/lsp.json')
    if (hasProjectAllowRules(cwd)) files.push('.ravenclaw/permissions.json (allow rules)')
    if (hasProjectPlugins(cwd)) files.push('.ravenclaw/plugins/')
  }
  const commands = repositoryGitCommands(cwd)
  if (commands.length > 0) files.push(`git configuration (${commands.join(', ')})`)
  return files
}

/** What a host shows when it opens a session in a project that is not trusted. */
export function untrustedProjectNotice(cwd: string, trust: ProjectTrust, home: string): string | undefined {
  if (trust.trusted) return undefined
  const files = trustGatedFiles(cwd, home)
  if (files.length === 0) return undefined
  return `${JSON.stringify(trust.root).slice(1, -1)} is not trusted, so RavenClaw ignores: ${files.join(', ')}. ` +
    'These files can run commands or grant permissions. If you trust them, run `raven trust` in that folder and start a new session.'
}

function isSameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}
