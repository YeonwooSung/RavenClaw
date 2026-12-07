import type { RoundEnd } from '../types'

export interface ResearchTurnStart {
  sessionId: string
  turnId: string
  requestMessageId: string
  projectId: string
  version: string
  startedAt: number
}

export interface ResearchTurnHandle {
  sessionId: string
  turnId: string
  generation: number
}

export interface ResearchModelAttempt {
  round: number
  /** One-based ordinal across all model attempts in the turn, including grace. */
  attempt: number
  model: string
  outcome: 'completed' | 'retry' | 'fallback' | 'cancelled' | 'failed' | 'output_escalated' | 'context_retry'
}

export interface ResearchToolResult {
  round: number
  tool: string
  outcome:
    | 'success'
    | 'permission_denied' // Legacy records did not distinguish the source.
    | 'permission_policy_denied'
    | 'permission_hook_denied'
    | 'permission_user_denied'
    | 'permission_ignored'
    | 'permission_repeat_blocked'
    | 'stall_blocked'
    | 'cancelled'
    | 'execution_error'
  executed: boolean
}

export type ResearchTurnEndReason = RoundEnd['reason'] | 'turn_error'

export interface ResearchTurnObserver {
  startTurn(input: Omit<ResearchTurnStart, 'projectId' | 'version'>): ResearchTurnHandle | undefined
  modelAttempt(handle: ResearchTurnHandle, event: ResearchModelAttempt): void
  toolResult(handle: ResearchTurnHandle, event: ResearchToolResult): void
  finishTurn(handle: ResearchTurnHandle, reason: ResearchTurnEndReason, endedAt: number): void
  clearSession(sessionId: string): void
}

export interface ResearchReport {
  startedTurns: number
  toolTurns: number
  repeatedFailureTurns: number
  unknownTurns: number
  unknownTurnsWithLaterTurn: number
  endReasons: Partial<Record<ResearchTurnEndReason, number>>
  toolOutcomes: Partial<Record<ResearchToolResult['outcome'], number>>
  modelOutcomes: Partial<Record<ResearchModelAttempt['outcome'], number>>
  samples: Array<{ sessionId: string; turnId: string }>
}
