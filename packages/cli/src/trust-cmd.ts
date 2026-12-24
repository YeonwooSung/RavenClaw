import {
  AGENT_SHELL_ENV,
  projectRoot,
  ravenclawHome,
  readTrustStore,
  safeText,
  setProjectTrust,
  trustGatedFiles,
} from '@ravenclaw/core'
import type { ParsedArgv } from './args'

const OPEN_SESSIONS =
  'Sessions that are open keep their decision: restart raven or use `/resume <id>` (`/new` is not enough), and restart `raven serve` and bots.'

/** The agent must not decide this, so a shell that its Bash tool started cannot. */
export function trustRefusal(parsed: ParsedArgv, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const grants = parsed.flags.trustProject === true || (parsed.cmd === 'trust' && parsed.trustAction === undefined)
  if (!grants || !env[AGENT_SHELL_ENV]) return undefined
  return 'raven: only a person can trust a project. Run this in your own terminal, not through the agent.'
}

export function runTrustCommand(opts: {
  action: 'trust' | 'revoke' | 'list'
  cwd: string
  extra?: string | undefined
  home?: string
}): { text: string; code: number } {
  if (opts.extra !== undefined) return { text: 'usage: raven trust [--revoke|--list] [--cwd <dir>]', code: 2 }
  const home = opts.home ?? ravenclawHome()
  try {
    if (opts.action === 'list') {
      const projects = readTrustStore(home)
      if (!projects) return { text: 'trusted-projects.json is damaged, so no project is trusted. Fix it or delete it.', code: 1 }
      return { text: projects.map((project) => safeText(project.path)).join('\n') || 'no trusted projects', code: 0 }
    }
    const root = projectRoot(opts.cwd)
    const name = safeText(root)
    if (opts.action === 'revoke') {
      return { text: setProjectTrust(root, false, home) ? `no longer trusted: ${name}\n${OPEN_SESSIONS}` : `not trusted: ${name}`, code: 0 }
    }
    const added = setProjectTrust(root, true, home)
    const files = trustGatedFiles(opts.cwd, home)
    return {
      text: [
        `${added ? 'trusted' : 'already trusted'}: ${name}`,
        ...(files.length > 0 ? [`Now in effect: ${files.join(', ')}`] : []),
        OPEN_SESSIONS,
        'This covers later changes to these files, in every folder and worktree of the project. Undo it with `raven trust --revoke`.',
      ].join('\n'),
      code: 0,
    }
  } catch (error) {
    return { text: safeText(error instanceof Error ? error.message : String(error)), code: 1 }
  }
}
