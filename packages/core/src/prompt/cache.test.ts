import { describe, expect, test } from 'bun:test'
import type { Message } from '../types'
import { hashSystemParts, injectMidTurnHint } from './cache'
import { buildSystemParts } from './builder'

function user(id: string, text: string, createdAt: number): Message {
  return {
    id,
    role: 'user',
    blocks: [{ type: 'text', text }],
    createdAt,
  }
}

function assistant(id: string, text: string, createdAt: number): Message {
  return {
    id,
    role: 'assistant',
    blocks: [{ type: 'text', text }],
    createdAt,
  }
}

function tool(id: string, toolUseId: string, text: string, createdAt: number): Message {
  return {
    id,
    role: 'tool',
    toolUseId,
    ok: true,
    blocks: [{ type: 'text', text }],
    createdAt,
  }
}

describe('hashSystemParts', () => {
  test('same SystemPart[] hash across two rounds', () => {
    const input = {
      cwd: '/workspace/demo',
      permissionMode: 'default' as const,
      projectFilesText: 'frozen',
      git: { branch: 'main', head: 'deadbeef', dirty: false },
    }
    const a = hashSystemParts(buildSystemParts(input))
    const b = hashSystemParts(buildSystemParts(input))
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  test('stable part hash is identical across default and plan', () => {
    const input = {
      cwd: '/workspace/demo',
      permissionMode: 'default' as const,
      projectFilesText: 'frozen',
      git: { branch: 'main', head: 'deadbeef', dirty: false },
    }
    const def = buildSystemParts(input)
    const plan = buildSystemParts({ ...input, permissionMode: 'plan' })
    expect(hashSystemParts(def[0] ? [def[0]] : [])).toBe(hashSystemParts(plan[0] ? [plan[0]] : []))
    expect(hashSystemParts(def)).not.toBe(hashSystemParts(plan))
  })
})

describe('injectMidTurnHint', () => {
  test('suffixes the last tool text and does not add a user row', () => {
    const messages: Message[] = [
      user('u1', 'list files', 1),
      assistant('a1', 'calling glob', 2),
      tool('t1', 'call_1', 'old-tool', 3),
      assistant('a2', 'calling again', 4),
      tool('t2', 'call_2', 'newest-tool', 5),
    ]
    const snapshot = structuredClone(messages)
    const out = injectMidTurnHint(messages, 'hint')

    expect(out.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(out).toHaveLength(messages.length)
    expect(out[4]).toMatchObject({
      role: 'tool',
      toolUseId: 'call_2',
      blocks: [{ type: 'text', text: 'newest-tool\nhint' }],
    })
    expect(out[2]).toMatchObject({
      role: 'tool',
      blocks: [{ type: 'text', text: 'old-tool' }],
    })
    expect(messages).toEqual(snapshot)
    expect(out).not.toBe(messages)
  })

  test('appends a marked user row after a final assistant and leaves older rows alone', () => {
    const messages: Message[] = [
      user('u1', 'hello', 1),
      tool('t1', 'call_1', 'old-tool', 2),
      assistant('a2', 'second', 3),
    ]
    const out = injectMidTurnHint(messages, 'hint', 'steer')
    expect(out).toHaveLength(4)
    for (const [i, msg] of messages.entries()) expect(out[i]).toBe(msg)
    expect(out[3]).toMatchObject({
      role: 'user',
      blocks: [{ type: 'text', text: 'hint', midTurn: 'steer' }],
    })
  })

  test('appends a user row after a final user message', () => {
    const messages: Message[] = [user('u1', 'hello', 1)]
    const snapshot = structuredClone(messages)
    const out = injectMidTurnHint(messages, 'hint')
    expect(out).toHaveLength(2)
    expect(out[0]).toEqual(messages[0])
    expect(out[1]).toMatchObject({
      role: 'user',
      blocks: [{ type: 'text', text: 'hint' }],
    })
    expect(out[1]?.id).not.toBe('u1')
    expect(messages).toEqual(snapshot)
  })

  test('does not suffix an assistant without a text block; appends a user row', () => {
    const thinkingOnly: Message = {
      id: 'a1',
      role: 'assistant',
      blocks: [{ type: 'thinking', text: 'hmm' }],
      createdAt: 2,
    }
    const messages: Message[] = [user('u1', 'hello', 1), thinkingOnly]
    const out = injectMidTurnHint(messages, 'hint')
    expect(out).toHaveLength(3)
    expect(out[1]).toEqual(thinkingOnly)
    expect(out[2]).toMatchObject({
      role: 'user',
      blocks: [{ type: 'text', text: 'hint' }],
    })
  })
})
