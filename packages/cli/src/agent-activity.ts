import type { AgentActivityEvent, AgentActivityStatus } from '@ravenclaw/core'
import { createLiveEventBatch } from './live-event-batch'
import { applyStreamEvent, type TranscriptRow } from './transcript'

export type AgentActivity = Omit<Extract<AgentActivityEvent, { type: 'started' }>, 'type'> & {
  status: AgentActivityStatus
  rows: TranscriptRow[]
}

export function agentActivityTitle(agent: AgentActivity): string {
  return agent.description?.trim() || agent.prompt.trim() || agent.agent
}

export function createAgentActivity() {
  const agents = new Map<string, AgentActivity>()
  const streams = new Map<string, ReturnType<typeof createLiveEventBatch>>()
  let snapshot: AgentActivity[] | undefined

  function update(agent: AgentActivity) {
    agents.set(agent.id, agent)
    snapshot = undefined
  }

  return {
    list: () => snapshot ??= [...agents.values()],
    clear() {
      for (const stream of streams.values()) stream.discard()
      agents.clear()
      streams.clear()
      snapshot = undefined
    },
    observe(event: AgentActivityEvent) {
      const { id } = event
      if (event.type === 'started') {
        const { type, ...agent } = event
        update({ ...agent, status: 'running', rows: [{ kind: 'user', text: agent.prompt }] })
        streams.set(id, createLiveEventBatch((events) => {
          const current = agents.get(id)
          if (!current) return
          const rows = events.reduce(applyStreamEvent, current.rows)
          if (rows !== current.rows) update({ ...current, rows })
        }))
        return
      }
      const stream = streams.get(id)
      if (event.type === 'stream') {
        stream?.push(event.event)
        return
      }
      stream?.flush()
      streams.delete(id)
      const agent = agents.get(id)
      if (!agent) return
      const result = event.result?.trim()
      const last = agent.rows.at(-1)
      const shown = last?.kind === 'assistant' ? last.text.trim()
        : last?.kind === 'tool' ? last.result?.content.trim() : undefined
      const rows = result && shown !== result
        ? [...agent.rows, { kind: 'status' as const, message: 'Final result' }, { kind: 'assistant' as const, text: result }]
        : agent.rows
      update({ ...agent, status: event.status, rows })
    },
  }
}
