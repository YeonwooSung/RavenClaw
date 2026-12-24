import type { Tool, ToolContext } from '../types'
import { turnTrust } from '../trust'
import { parseWithSchema } from './parse'
import { exitSessionWorktree, getSessionWorktree, savedRefsSummary, type WorktreeExitAction } from './session-worktree'

export interface ExitWorktreeInput {
  action: WorktreeExitAction
  discard_changes?: boolean
}

const inputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: ['keep', 'remove'] },
    discard_changes: { type: 'boolean' },
  },
}

export const exitWorktreeTool: Tool<ExitWorktreeInput, string> = {
  name: 'ExitWorktree',
  description:
    'Leave the session git worktree and restore the original cwd. action keep leaves the worktree on disk; remove deletes it. remove fails unless discard_changes is true when the worktree is dirty, its current commits or those on its own branch are on no other branch, or another worktree is inside it. No-op if this session is not in a worktree.',
  inputSchema,
  parse(input: unknown) {
    return parseWithSchema<ExitWorktreeInput>(inputSchema, input)
  },
  isEnabled(ctx: ToolContext) {
    return getSessionWorktree(ctx.turn.sessionId) !== undefined
  },
  isConcurrencySafe() {
    return false
  },
  isReadOnly() {
    return false
  },
  interruptBehavior() {
    return 'block'
  },
  async checkPermissions() {
    return { behavior: 'ask', message: 'Leave this git worktree?', saveAs: 'session' }
  },
  async execute(input: ExitWorktreeInput, ctx: ToolContext) {
    if (ctx.signal.aborted) throw abortError()
    if (!getSessionWorktree(ctx.turn.sessionId)) return 'No session worktree'
    const result = exitSessionWorktree(ctx.turn.sessionId, input.action, input.discard_changes, turnTrust(ctx.turn))
    if (!result.ok) return `ExitWorktree failed: ${result.error}`
    ctx.turn.cwd = result.cwd
    if (ctx.session) delete ctx.session.job
    const store = ctx.store
    if (store) {
      try {
        const session = ctx.session ?? (await store.loadSession(ctx.turn.sessionId)).session
        delete session.job
        session.updatedAt = Date.now()
        await store.upsertSession(session)
      } catch {
        // worktree is gone; next load can omit job until upsert succeeds
      }
    }
    if (input.action === 'keep') return 'Left worktree (kept)'
    if (!result.saved) return 'Left worktree (removed)'
    const { refs, inspect } = savedRefsSummary(result.saved)
    return (
      'Left worktree (removed)\n' +
      `Saved commits left behind by reset, amend, rebase or checkout: ${result.saved.length}, as ${refs.join(', ')}. ` +
      `Look at them with: ${inspect}`
    )
  },
}

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' })
}
