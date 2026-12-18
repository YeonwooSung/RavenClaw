import { expect, test } from 'bun:test'
import { escalatedOutputTokens, isTruncatedStop } from './model-executor'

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
