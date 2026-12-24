import { compactTranscript, type SmallTail } from '../compact/prune'
import { forgetReadsNotInTail } from '../tools/read-files'
import type { LoopState } from './phases'

/** Compacts the running turn. Undefined when there is nothing to cut. */
export async function compactTurn(
  state: LoopState,
  smallTail?: SmallTail,
): Promise<{ summary: string; generation: number } | undefined> {
  const { turn } = state
  const result = await compactTranscript({
    messages: turn.messages,
    compact: state.compact,
    ...(smallTail ? { smallTail } : {}),
    provider: state.provider,
    model: state.model,
    signal: turn.abort.signal,
    store: state.store,
    sessionId: turn.sessionId,
    generation: turn.compactGeneration,
    cwd: turn.projectCwd ?? turn.cwd,
    readCwd: turn.cwd,
    ...(state.todos !== undefined ? { todos: state.todos } : {}),
  })
  if (!result) return undefined
  turn.messages = result.messages
  forgetReadsNotInTail(turn, result.messages)
  turn.compactGeneration = result.generation
  state.compactBoundaryId = result.messages.at(-1)?.id
  return result
}
