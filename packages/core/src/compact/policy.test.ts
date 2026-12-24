import { describe, expect, test } from 'bun:test'
import { reserveOutputTokens } from '../cost/models'
import type { CompactPolicy, ModelProfile } from '../types'
import {
  COMPACTION_PROMPT_TOKENS,
  compactThreshold,
  defaultCompactPolicy,
  hardLimit,
  nearCompact,
  shouldAutocompact,
} from './policy'

function model(over: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'test',
    contextWindow: 200_000,
    reserveOutputTokens: 20_000,
    inputUsdPerMTok: 0,
    outputUsdPerMTok: 0,
    cacheReadUsdPerMTok: 0,
    cacheWriteUsdPerMTok: 0,
    supportsThinking: false,
    ...over,
  }
}

function compact(over: Partial<CompactPolicy> = {}): CompactPolicy {
  return { ...defaultCompactPolicy(), ...over }
}

describe('defaultCompactPolicy', () => {
  test('buffers and restore caps match the spec defaults', () => {
    expect(defaultCompactPolicy()).toEqual({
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
    })
  })
})

describe('compactThreshold / hardLimit', () => {
  test('200k window, 20k reserve, 13k buffer → threshold 167_000', () => {
    expect(compactThreshold(model(), compact())).toBe(167_000)
  })

  test('hard limit is window minus blockingBufferWhenManual', () => {
    expect(hardLimit(model(), compact())).toBe(197_000)
  })

  test('small windows get half the usable window, larger ones the plain formula', () => {
    const at = (contextWindow: number) => {
      const profile = model({ contextWindow, reserveOutputTokens: reserveOutputTokens(contextWindow) })
      return compactThreshold(profile, compact())
    }
    expect([8_000, 16_000].map(at)).toEqual([3_600, 7_200])
    for (const window of [32_000, 128_000, 1_000_000]) {
      expect(at(window)).toBe(window - reserveOutputTokens(window) - 13_000)
    }
    // Half of a 4k window would be over its hard limit.
    expect(at(4_000)).toBe(1_000)
  })
})

describe('shouldAutocompact', () => {
  test('unanchored estimate compacts at the same threshold as an anchor', () => {
    const decide = (estimatedTokens: number, anchoredTokens?: number) =>
      shouldAutocompact({
        enabled: true,
        estimatedTokens,
        ...(anchoredTokens === undefined ? {} : { anchoredTokens }),
        model: model(),
        compact: compact(),
        consecutiveFailures: 0,
      })
    const first = compactThreshold(model(), compact()) - COMPACTION_PROMPT_TOKENS
    expect([decide(first - 1), decide(first)]).toEqual(['skip', 'compact'])
    expect([decide(0, first - 1), decide(0, first)]).toEqual(['skip', 'compact'])
  })

  test('anchored over threshold → compact', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        anchoredTokens: 167_000,
        estimatedTokens: 10,
        model: model(),
        compact: compact(),
        consecutiveFailures: 0,
      }),
    ).toBe('compact')
  })

  test('compact off + over hard limit → context_full', () => {
    expect(
      shouldAutocompact({
        enabled: false,
        estimatedTokens: 197_000,
        model: model(),
        compact: compact({ enabled: false }),
        consecutiveFailures: 0,
      }),
    ).toBe('context_full')
  })

  test('compaction off or exhausted: a measured prompt decides, not the estimate', () => {
    const decide = (enabled: boolean, anchoredTokens: number, estimatedTokens: number) =>
      shouldAutocompact({
        enabled,
        anchoredTokens,
        estimatedTokens,
        model: model(),
        compact: compact({ enabled }),
        consecutiveFailures: enabled ? 3 : 0,
      })
    for (const enabled of [true, false]) {
      expect(decide(enabled, 196_999, 300_000)).toBe('skip')
      expect(decide(enabled, 197_000, 10)).toBe('context_full')
    }
  })

  test('compact off + under hard limit → skip', () => {
    expect(
      shouldAutocompact({
        enabled: false,
        estimatedTokens: 196_999,
        model: model(),
        compact: compact({ enabled: false }),
        consecutiveFailures: 0,
      }),
    ).toBe('skip')
  })

  test('unanchored first request over hard limit → compact', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        estimatedTokens: 197_000,
        model: model(),
        compact: compact(),
        consecutiveFailures: 0,
      }),
    ).toBe('compact')
  })

  test('forceReactive compact even without an anchored sample', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        estimatedTokens: 10,
        model: model(),
        compact: compact(),
        consecutiveFailures: 0,
        forceReactive: true,
      }),
    ).toBe('compact')
  })

  test('circuit-breaker: 3 failures then skip', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        anchoredTokens: 180_000,
        estimatedTokens: 180_000,
        model: model(),
        compact: compact(),
        consecutiveFailures: 3,
      }),
    ).toBe('skip')
  })

  test('circuit-breaker over hard limit → context_full', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        anchoredTokens: 198_000,
        estimatedTokens: 198_000,
        model: model(),
        compact: compact(),
        consecutiveFailures: 3,
      }),
    ).toBe('context_full')
  })

  test('cache expiry + enough tokens → compact', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        estimatedTokens: 2000,
        model: model(),
        compact: compact(),
        consecutiveFailures: 0,
        lastRequestAt: 0,
        now: 3_600_000,
      }),
    ).toBe('compact')
  })

  test('cache expiry just under the idle window → skip', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        estimatedTokens: 2000,
        model: model(),
        compact: compact(),
        consecutiveFailures: 0,
        lastRequestAt: 0,
        now: 3_599_999,
      }),
    ).toBe('skip')
  })

  test('cache expiry under cacheExpiryMinTokens → skip', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        estimatedTokens: 1999,
        model: model(),
        compact: compact(),
        consecutiveFailures: 0,
        lastRequestAt: 0,
        now: 3_600_000,
      }),
    ).toBe('skip')
  })

  test('cache expiry without lastRequestAt does not compact', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        estimatedTokens: 2000,
        model: model(),
        compact: compact(),
        consecutiveFailures: 0,
        now: 3_600_000,
      }),
    ).toBe('skip')
  })

  test('cache expiry off when cacheExpiryMs is unset', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        estimatedTokens: 2000,
        model: model(),
        compact: compact({ cacheExpiryMs: undefined }),
        consecutiveFailures: 0,
        lastRequestAt: 0,
        now: 3_600_000,
      }),
    ).toBe('skip')
  })

  test('cache expiry does not override circuit-breaker', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        estimatedTokens: 2000,
        model: model(),
        compact: compact(),
        consecutiveFailures: 3,
        lastRequestAt: 0,
        now: 3_600_000,
      }),
    ).toBe('skip')
  })

  test('fresh cache still autocompacts when anchored over threshold', () => {
    expect(
      shouldAutocompact({
        enabled: true,
        anchoredTokens: 167_000,
        estimatedTokens: 10,
        model: model(),
        compact: compact(),
        consecutiveFailures: 0,
        lastRequestAt: 3_600_000,
        now: 3_600_000,
      }),
    ).toBe('compact')
  })

  test('shouldAutocompact counts COMPACTION_PROMPT_TOKENS against the threshold', () => {
    const dummyModel = model({ contextWindow: 10_000, reserveOutputTokens: 1_000 })
    const compactPolicy = defaultCompactPolicy()
    const threshold = compactThreshold(dummyModel, compactPolicy)
    const decision = shouldAutocompact({
      enabled: true,
      estimatedTokens: threshold - 500,
      anchoredTokens: threshold - 500,
      model: dummyModel,
      compact: compactPolicy,
      consecutiveFailures: 0,
    })
    expect(decision).toBe('compact')
  })
})

describe('nearCompact', () => {
  test('false when far from threshold', () => {
    expect(
      nearCompact({
        estimatedTokens: 100_000,
        model: model(),
        compact: compact(),
      }),
    ).toBe(false)
  })

  test('true within 2k of threshold', () => {
    // threshold 167_000 → warn at 165_000
    expect(
      nearCompact({
        estimatedTokens: 165_000,
        model: model(),
        compact: compact(),
      }),
    ).toBe(true)
  })

  test('true at 80% of window−reserve', () => {
    // (200_000 - 20_000) * 0.8 = 144_000
    expect(
      nearCompact({
        estimatedTokens: 10,
        model: model(),
        compact: compact(),
        usage: { input: 144_000 },
      }),
    ).toBe(true)
  })

  test('cached prompt tokens count toward the window', () => {
    const near = (usage: { input: number; cacheRead?: number; cacheWrite?: number }) =>
      nearCompact({ estimatedTokens: 10, model: model(), compact: compact(), usage })
    expect(near({ input: 1_000, cacheRead: 140_000, cacheWrite: 3_000 })).toBe(true)
    expect(near({ input: 1_000, cacheRead: 139_999, cacheWrite: 3_000 })).toBe(false)
  })
})
