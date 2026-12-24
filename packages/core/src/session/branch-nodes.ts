import { isRestoredNotes } from '../loop/repair'
import type { SessionBranchNode } from '../types'

/** Why a store refuses a compaction whose kept messages belong to another branch as well. */
export const SHARED_WITH_BRANCH =
  'cannot compact yet: the messages to keep also belong to another branch (/branch) of this session. ' +
  'Send more messages in this branch and try again, or start over with /new.'

/** Leaves out the notes compactions restored. What followed one follows the row before it. */
export function withoutNotesNodes(nodes: SessionBranchNode[]): SessionBranchNode[] {
  const notes = new Map(nodes.filter((node) => isRestoredNotes(node.message)).map((node) => [node.message.id, node]))
  return nodes.filter((node) => !notes.has(node.message.id)).map((node) => {
    let { parentId } = node
    for (let note = notes.get(parentId ?? ''); note; note = notes.get(parentId ?? '')) parentId = note.parentId
    return { message: node.message, parentId }
  })
}
