import type { TokenUsage } from '@ravenclaw/core'

/**
 * Usage of a Chat Completions or Responses reply. Both count cached tokens in the prompt,
 * and `TokenUsage.input` does not. Undefined when nothing is reported.
 */
export function mapOpenAIUsage(value: unknown): TokenUsage | undefined {
  const raw = asRecord(value)
  if (!raw) return undefined
  const details = asRecord(raw.prompt_tokens_details) ?? asRecord(raw.input_tokens_details)
  const prompt = num(raw.prompt_tokens) ?? num(raw.input_tokens) ?? 0
  const cacheRead = num(details?.cached_tokens) ?? num(raw.cache_read_input_tokens) ?? 0
  const cacheWrite = num(details?.cache_write_tokens) ?? num(raw.cache_creation_input_tokens) ?? 0
  // Only Anthropic field names: `input_tokens` already leaves out the cache.
  const separate =
    !details &&
    num(raw.prompt_tokens) === undefined &&
    (num(raw.cache_read_input_tokens) ?? num(raw.cache_creation_input_tokens)) !== undefined
  const usage: TokenUsage = {
    input: separate ? prompt : Math.max(0, prompt - cacheRead - cacheWrite),
    output: num(raw.completion_tokens) ?? num(raw.output_tokens) ?? 0,
    cacheRead,
    cacheWrite,
  }
  if (prompt === 0 && usage.output === 0 && cacheRead === 0 && cacheWrite === 0) return undefined
  return usage
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
