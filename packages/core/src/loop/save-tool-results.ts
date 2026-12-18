import { PersistError, type Message, type SessionStore } from '../types'

// Both stores upsert by message ID. Reuse the exact rows, even if the first
// write committed before its caller observed the error. Never rerun a tool.
export async function saveToolResults(
  store: SessionStore,
  sessionId: string,
  rows: Array<Extract<Message, { role: 'tool' }>>,
): Promise<void> {
  try {
    await store.persistToolResults(sessionId, rows)
  } catch (error) {
    if (!(error instanceof PersistError) || (error.code !== 'busy' && error.code !== 'locked')) throw error
    // Yield outside the store mutex so another local writer can finish.
    await new Promise<void>(resolve => setTimeout(resolve, 50))
    await store.persistToolResults(sessionId, rows)
  }
}
