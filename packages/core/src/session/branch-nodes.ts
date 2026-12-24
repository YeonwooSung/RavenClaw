import { isRestoredNotes } from '../loop/repair'
import type { SessionBranchNode } from '../types'

/** Leaves out the notes compactions restored. What followed one follows the row before it. */
export function withoutNotesNodes(nodes: SessionBranchNode[]): SessionBranchNode[] {
  const notes = new Map(nodes.filter((node) => isRestoredNotes(node.message)).map((node) => [node.message.id, node]))
  return nodes.filter((node) => !notes.has(node.message.id)).map((node) => {
    let { parentId } = node
    for (let note = notes.get(parentId ?? ''); note; note = notes.get(parentId ?? '')) parentId = note.parentId
    return { message: node.message, parentId }
  })
}
