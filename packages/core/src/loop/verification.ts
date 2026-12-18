import { isVerificationCommand } from '../prompt/coding-posture'
import type { ToolOutcome } from './tool-outcome'

const writes = new Set(['Edit', 'Write', 'ApplyPatch', 'NotebookEdit'])

// Bash does not report a file diff. Recognize common writes even when the
// command fails after a partial write. Never run an extra command to probe it.
function shellMayWrite(command: string): boolean {
  return /(?:^|[;&|\n])\s*(?:(?:\S+\/)?(?:touch|mkdir|mv|cp|rm|tee|patch|install|truncate|unzip|rsync)\b|(?:sed|perl)\s+[^\n]*-\w*i|git\s+(?:apply|restore|checkout|reset|clean|merge|revert|cherry-pick)\b|(?:python[\d.]*|node|bun|ruby)\s+(?:-c|-e|<<))/.test(command)
    || /(?:^|[^>])>>?\s*(?![&\s>]|\/dev\/null\b)\S|\b(?:writeFile(?:Sync)?|write_text|write_bytes)\s*\(|--(?:write|fix)\b/.test(command)
}

export class Verification {
  private revision = 0
  private verified = 0
  private failures = new Set<string>()
  private retries = 0

  record(name: string, input: unknown, result: ToolOutcome): void {
    if (result.changedFiles.length || (writes.has(name) && result.ok)) this.revision++
    if (name !== 'Bash') return
    const { command, run_in_background } = (input ?? {}) as { command?: unknown; run_in_background?: boolean }
    if (typeof command !== 'string') return
    const key = command.trim()
    if (!isVerificationCommand(key)) {
      if (shellMayWrite(key)) this.revision++
      return
    }
    if (run_in_background) return
    if (result.ok && result.exitCode === 0) {
      this.verified = this.revision
      this.failures.delete(key)
    } else {
      this.failures.add(key)
    }
  }

  reason(): 'verification_failed' | 'completed_unverified' | 'completed' {
    if (this.failures.size) return 'verification_failed'
    return this.verified === this.revision ? 'completed' : 'completed_unverified'
  }

  nextHint(): string | undefined {
    const reason = this.reason()
    if (reason === 'completed' || this.retries >= 2) return
    this.retries++
    return reason === 'verification_failed'
      ? 'Verification failed or returned no exit code. Inspect the failure, fix the cause and rerun the failed check in the foreground. Report unresolved failures honestly.'
      : 'Code changed this turn but no test or lint command ran successfully after the latest edit. Run a relevant project check in the foreground or explain why verification is unavailable.'
  }
}
