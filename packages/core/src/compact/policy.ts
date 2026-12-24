import { promptTokens } from '../cost/tracker'
import type { CompactPolicy, ModelProfile, TokenUsage } from '../types'

export function defaultCompactPolicy(): CompactPolicy {
  return {
    enabled: true,
    autoCompactBuffer: 13_000,
    blockingBufferWhenManual: 3_000,
    protectLastMessages: 20,
    keepRecentFiles: 5,
    maxCharsPerRestoredFile: 5_000,
    maxCharsRestoredFilesTotal: 50_000,
    maxCharsPerRestoredSkill: 5_000,
    maxCharsRestoredSkillsTotal: 25_000,
    maxConsecutiveFailures: 3,
    llmSummarize: false,
    cacheExpiryMs: 3_600_000,
    cacheExpiryMinTokens: 2000,
  }
}

export const COMPACTION_PROMPT_TOKENS = 1024

export function compactThreshold(model: ModelProfile, compact: CompactPolicy): number {
  const usable = model.contextWindow - model.reserveOutputTokens
  // The buffer takes most of a small window, and every short chat would be over the rest.
  const floor = Math.min(Math.floor(usable / 2), hardLimit(model, compact))
  return Math.max(usable - compact.autoCompactBuffer, floor)
}

export function hardLimit(model: ModelProfile, compact: CompactPolicy): number {
  return model.contextWindow - compact.blockingBufferWhenManual
}

export function shouldAutocompact(opts: {
  enabled: boolean
  /** The prompt size last reported by the provider, if it still describes this transcript. */
  anchoredTokens?: number
  estimatedTokens: number
  model: ModelProfile
  compact: CompactPolicy
  consecutiveFailures: number
  forceReactive?: boolean
  lastRequestAt?: number
  now?: number
}): 'skip' | 'compact' | 'context_full' {
  const broken =
    !opts.enabled || opts.consecutiveFailures >= opts.compact.maxConsecutiveFailures

  if (broken) {
    return (opts.anchoredTokens ?? opts.estimatedTokens) >= hardLimit(opts.model, opts.compact) ? 'context_full' : 'skip'
  }

  if (opts.forceReactive) return 'compact'

  const expiryMs = opts.compact.cacheExpiryMs
  const minTokens = opts.compact.cacheExpiryMinTokens ?? 0
  if (
    expiryMs !== undefined &&
    opts.lastRequestAt !== undefined &&
    (opts.now ?? Date.now()) - opts.lastRequestAt >= expiryMs &&
    opts.estimatedTokens >= minTokens
  ) {
    return 'compact'
  }

  // Not every server reports usage, so the estimate alone can also reach the threshold.
  const tokens = Math.max(opts.estimatedTokens, opts.anchoredTokens ?? 0)
  return tokens + COMPACTION_PROMPT_TOKENS >= compactThreshold(opts.model, opts.compact) ? 'compact' : 'skip'
}

const NEAR_COMPACT_TOKENS = 2000
const NEAR_COMPACT_USAGE_RATIO = 0.8

export function nearCompact(opts: {
  estimatedTokens: number
  model: ModelProfile
  compact: CompactPolicy
  usage?: Pick<TokenUsage, 'input'> & Partial<TokenUsage>
}): boolean {
  if (
    opts.compact.enabled &&
    opts.estimatedTokens >= compactThreshold(opts.model, opts.compact) - NEAR_COMPACT_TOKENS
  ) {
    return true
  }
  if (opts.usage !== undefined) {
    const usable = opts.model.contextWindow - opts.model.reserveOutputTokens
    if (promptTokens(opts.usage) >= NEAR_COMPACT_USAGE_RATIO * usable) return true
  }
  return false
}
