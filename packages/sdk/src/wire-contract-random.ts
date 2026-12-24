import { createStructuredOutputTool } from '@ravenclaw/core'
import { isBranchRefusal, withHarness, type HarnessOptions, type WireHarness } from './wire-contract-harness.ts'
import type { Reply, VendorName } from './wire-contract-vendor.ts'

/** mulberry32: small, and the same on every platform. */
function randomSource(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

const SCHEMA = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }

const CALLS: Array<{ name: string; args: string }> = [
  { name: 'Write', args: '{"path":"a.ts","content":"let a = \\"✓\\"\\n"}' },
  { name: 'Read', args: '{"path":"a.ts"}' },
  { name: 'Read', args: '{"path":"missing.ts"}' },
  { name: 'Glob', args: '{"pattern":"**/*"}' },
  { name: 'TodoWrite', args: '{"items":[{"id":"1","text":"test","status":"pending"}]}' },
  { name: 'Snap', args: '{}' },
  { name: 'Snap', args: '' },
  { name: 'EnterPlanMode', args: '{}' },
  { name: 'ExitPlanMode', args: '{}' },
  { name: 'StructuredOutput', args: '{"ok":true}' },
  { name: 'NoSuchTool', args: '{"a":1}' },
  { name: 'Write', args: '{"path":"a.ts","content":' },
  { name: 'Read', args: '["a.ts"]' },
]

/** What happened in a run, to see that the generator reaches every case. */
export type Seen = Map<string, number>

/** One conversation of several turns that mixes the scenarios. The same seed gives the same conversation. */
export async function runSeed(seed: number, seen: Seen = new Map()): Promise<void> {
  const random = randomSource(seed)
  const chance = (p: number): boolean => random() < p
  const upTo = (n: number): number => 1 + Math.floor(random() * n)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T
  const note = (what: string): void => void seen.set(what, (seen.get(what) ?? 0) + 1)

  let harness: WireHarness | undefined
  const queued: string[] = []

  const reply = (): Reply => {
    const engine = harness?.engine
    const running = engine !== undefined && engine.liveTurnId() !== null
    if (running && chance(0.1)) engine.enqueueSteer(`steer ${upTo(99)}`)
    if (running && chance(0.05)) queued.push(`queued ${upTo(99)}`)
    if (chance(0.04)) return { overflow: true }
    const out: Reply = {}
    if (chance(0.3)) out.thinking = pick(['', 'a plan ✓'])
    if (chance(0.85)) out.text = pick(['Done. 완료', 'Working on it 🛠️', '\n\n', 'x'.repeat(4_000)])
    if (chance(0.5)) out.calls = Array.from({ length: upTo(3) }, () => pick(CALLS))
    if (out.calls && chance(0.04)) out.calls.push({ name: 'Interrupt', args: '{}' })
    if (chance(0.1)) out.stop = 'length'
    if (chance(0.15)) out.promptTokens = pick([15_000, 28_000, 31_000])
    if (running && chance(0.03)) {
      const kind = pick(['cancel', 'interrupt'] as const)
      out.hang = () => engine.abort(kind)
    }
    return out
  }

  const options: HarnessOptions = {
    vendor: pick(['anthropic', 'chat', 'responses']),
    replies: reply,
    contextWindow: 32_000,
    compact: { protectLastMessages: upTo(6), llmSummarize: chance(0.5) },
    tools: [createStructuredOutputTool(SCHEMA)],
    engine: {
      maxRounds: 2 + upTo(6),
      verifyOnStop: chance(0.5),
      drainQueued: () => queued.shift(),
      ...(chance(0.3) ? { jsonSchema: SCHEMA } : {}),
    },
    ...(chance(0.2) ? { stopHook: `echo '{"message":"Check the docs."}'` } : {}),
  }

  try {
    await withHarness(options, async (h) => {
      harness = h
      for (let turns = 2 + upTo(6); turns > 0; turns--) {
        const prompt = `${pick(['go', 'and now?', 'y'.repeat(6_000)])} #${turns}`
        const first = h.vendors.requests.length
        const { end, events } = await h.submit(prompt)
        for (let at = first; at < h.vendors.requests.length; at++) {
          // A summary has no tools, and it may shorten the prompt.
          const tools = h.vendors.requests[at]?.body.tools as unknown[] | undefined
          if (tools?.length && !h.sent(at).includes(prompt)) throw new Error(`request ${at} lacks the prompt of its turn`)
        }
        note(`end: ${end.reason}`)
        for (const event of events) {
          if (event.type === 'compact') note('compact')
          if (event.type === 'status') note(event.message.replace(/\d+|(?<=: ).*/g, '…'))
        }
        if (chance(0.25)) {
          note('resume')
          await h.resume()
        }
        if (chance(0.1)) {
          note('compactNow')
          try {
            await h.engine.compactNow()
          } catch (error) {
            if (!isBranchRefusal(String(error))) throw error
          }
        }
        if (chance(0.15)) {
          note('branch')
          const rows = (await h.store.loadMessages?.(h.engine.session.id)) ?? []
          if (rows.length > 0) await h.engine.branchAt(pick(rows).id)
        }
        if (chance(0.15)) {
          const before = await h.rows()
          const { ok } = await h.engine.rewindLast()
          note(ok ? 'rewind' : 'rewind refused')
          if (!ok && (await h.rows()).join('\n') !== before.join('\n')) throw new Error('a refused rewind changed rows')
        }
        if (chance(0.15)) {
          note('switch vendor')
          await h.switchVendor(pick<VendorName>(['anthropic', 'chat', 'responses']))
        }
      }
      note('conversation')
      for (const rewrite of h.prefix.rewrites) note(`rewrite: ${rewrite}`)
      seen.set('requests', (seen.get('requests') ?? 0) + h.vendors.requests.length)
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`seed ${seed} failed. Run it again with RAVEN_WIRE_SEED=${seed}.\n${detail}`, { cause: error })
  }
}
