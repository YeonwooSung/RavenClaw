import { describe, expect, test } from 'bun:test'
import { escalatedOutputTokens, isContextOverflow, isTruncatedStop } from './model-executor'

test('output retry reserves context space and never shrinks a request', () => {
  const profile = { contextWindow: 32_000, reserveOutputTokens: 4_000 }
  expect(escalatedOutputTokens(profile)).toBe(31_000)
  expect(escalatedOutputTokens({ ...profile, contextWindow: 128_000 })).toBe(64_000)
  expect(escalatedOutputTokens({ ...profile, reserveOutputTokens: 31_000 })).toBeNull()
})

test('normal completion and missing reasons do not trigger output escalation', () => {
  for (const reason of [null, '', 'end_turn', 'stop']) expect(isTruncatedStop(reason)).toBe(false)
  for (const reason of ['length', 'MAX_TOKENS', 'max_output_tokens']) expect(isTruncatedStop(reason)).toBe(true)
})

describe('isContextOverflow', () => {
  const failure = (message: string, status?: number) =>
    Object.assign(new Error(message), { retryable: status === 429, ...(status ? { status } : {}) })

  test.each([
    'provider HTTP 400: {"error":{"message":"prompt is too long: 210000 tokens > 200000 maximum"}}',
    'prompt too long',
    'context length exceeded',
    'context_length_exceeded',
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
    'too many tokens',
    'Input is too long for requested model.',
    'Your input exceeds the context window of this model.',
    "'max_tokens' or 'max_completion_tokens' is too large: 4000. This model's maximum context length is 8192 tokens and your request has 5000 input tokens (4000 > 8192 - 5000).",
    'input length and `max_tokens` exceed context limit: 188240 + 21333 > 204658, decrease input length or `max_tokens` and try again',
  ])('matches %s', (message) => {
    expect(isContextOverflow(failure(message, 400))).toBe(true)
    expect(isContextOverflow(failure(message))).toBe(true)
  })

  test('matches status 413', () => {
    expect(isContextOverflow(failure('payload', 413))).toBe(true)
  })

  test.each([
    'max_tokens: 100000 > 64000, which is the maximum allowed number of output tokens',
    'max_tokens is too large for this context length: 9000 tokens requested',
    'max_completion_tokens must be less than the context length',
    'max_tokens: 70000 > 64000, which is the maximum allowed number of output tokens',
    'too many tokens per minute',
    'too many tokens per min',
    'Rate limit reached: too many tokens, please retry later',
    'Request too large: too many tokens on tokens per min (TPM)',
    'overloaded',
  ])('does not match %s', (message) => {
    expect(isContextOverflow(failure(message, 400))).toBe(false)
    expect(isContextOverflow(failure(message))).toBe(false)
  })

  test('never matches status 429', () => {
    expect(isContextOverflow(failure('too many tokens', 429))).toBe(false)
  })
})
