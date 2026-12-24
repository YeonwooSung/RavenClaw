import { describe, expect, test } from 'bun:test'
import { createStructuredOutputTool, type StreamEvent } from '@ravenclaw/core'
import { withHarness, type HarnessOptions, type WireHarness } from './wire-contract-harness.ts'
import { runSeed } from './wire-contract-random.ts'
import type { Reply, VendorName } from './wire-contract-vendor.ts'

const vendors: VendorName[] = ['anthropic', 'chat', 'responses']

const done: Reply = { text: 'Done. ✓ 완료' }
const calls = (...list: Array<[name: string, args: unknown]>): Reply => ({
  text: 'Working on it 🛠️',
  calls: list.map(([name, args]) => ({ name, args: typeof args === 'string' ? args : JSON.stringify(args) })),
})
const write = (path: string): Reply => calls(['Write', { path, content: 'x "quoted" 한글\n' }])
const statuses = (events: StreamEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'status' ? [event.message] : []))
const types = (events: StreamEvent[]): string[] => events.map((event) => event.type)

function contract(
  name: string,
  options: Omit<HarnessOptions, 'vendor'>,
  body: (harness: WireHarness, vendor: VendorName) => Promise<void>,
): void {
  describe(name, () => {
    for (const vendor of vendors) {
      test(vendor, () => withHarness({ ...options, vendor }, (harness) => body(harness, vendor)))
    }
  })
}

describe('loop to wire', () => {
  contract('tool round, then a second turn', { replies: [write('a.txt'), done, done] }, async (h) => {
    expect((await h.submit('write a file')).end.reason).toBe('completed')
    expect(await Bun.file(`${h.cwd}/a.txt`).text()).toBe('x "quoted" 한글\n')
    await h.submit('thanks')
    expect(h.vendors.requests).toHaveLength(3)
    expect(h.sent(2)).toContain('Done. ✓ 완료')
  })

  contract('parallel tools, one with an image, one unknown and one that fails', {
    replies: [
      calls(['Snap', {}], ['Glob', { pattern: '*' }], ['NoSuchTool', {}], ['Read', { path: 'missing.txt' }], ['Snap', {}]),
      done,
    ],
  }, async (h) => {
    expect((await h.submit('look around')).end.reason).toBe('completed')
    expect(h.sent(1)).toContain('unknown_tool')
    expect(h.sent(1)).toContain('iVBORw0KGgo=')
  })

  contract('verify-on-stop nudge', {
    engine: { verifyOnStop: true },
    replies: [write('a.ts'), done, done, done],
  }, async (h) => {
    const { end, events } = await h.submit('edit')
    expect(end.reason).toBe('completed_unverified')
    expect(statuses(events).filter((text) => text === 'verify on stop; retrying')).toHaveLength(2)
    expect(h.sent(-1)).toContain('no test or lint command ran')
  })

  contract('truncation nudge', {
    replies: [{ text: 'half', stop: 'length' }, { text: 'half of', stop: 'length' }, done, done],
  }, async (h) => {
    const { end, events } = await h.submit('explain')
    expect(end.reason).toBe('completed')
    expect(statuses(events)).toEqual(['output truncated; escalating', 'output truncated; continuing'])
    expect(h.sent(2)).toContain('cut off')
    await h.submit('next')
  })

  contract('schema nudge', {
    engine: { jsonSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } },
    tools: [createStructuredOutputTool({ type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } })],
    replies: [{ text: 'It is fine.' }, calls(['StructuredOutput', { ok: true }]), done],
  }, async (h) => {
    const { end, events } = await h.submit('report')
    expect(end.reason).toBe('completed')
    expect(statuses(events)).toEqual(['structured output required'])
    expect(h.sent(1)).toContain('Call StructuredOutput now')
  })

  contract('Stop hook', {
    stopHook: `echo '{"message":"Also update the changelog."}'`,
    replies: [write('a.txt'), done, done, done, done],
  }, async (h) => {
    const { events } = await h.submit('edit')
    expect(statuses(events)).toContain('stop hook; continuing')
    expect(h.sent(2)).toContain('Also update the changelog.')
    await h.submit('again')
  })

  contract('empty and thinking-only replies', {
    replies: [{}, { thinking: 'plan' }, { thinking: 'plan', ...write('a.txt') }, { thinking: 'check', ...done }, done],
  }, async (h) => {
    const { end, events } = await h.submit('go')
    expect(end.reason).toBe('completed')
    expect(statuses(events).some((text) => text.endsWith('retrying') || text.endsWith('continuing'))).toBe(true)
    await h.submit('next')
  })

  contract('last round without tools', {
    engine: { maxRounds: 2 },
    replies: [write('a.txt'), write('b.txt'), done, done],
  }, async (h) => {
    expect((await h.submit('edit')).end.reason).toBe('max_rounds')
    expect(h.sent(2)).toContain('last round')
    await h.submit('next')
  })

  contract('overflow in a tool round, then compact', {
    compact: { protectLastMessages: 2 },
    replies: [done, done, write('a.txt'), { overflow: true }, done, done],
  }, async (h) => {
    await h.submit('first question')
    await h.submit('second question')
    const { end, events } = await h.submit('write a file')
    expect(end.reason).toBe('completed')
    expect(types(events)).toContain('compact')
    expect(h.sent(4).length).toBeLessThan(h.sent(3).length)
    await h.resume()
    await h.submit('next')
  })

  contract('proactive compact with a summary from the model, then overflow', {
    contextWindow: 32_000,
    compact: { protectLastMessages: 2, llmSummarize: true },
    replies: [
      done, done, { ...write('a.txt'), promptTokens: 20_000 },
      { text: 'SUMMARY of the work' }, { overflow: true }, { text: 'SHORTER' }, done, done,
    ],
  }, async (h) => {
    await h.submit('first question')
    await h.submit('second question')
    const { end, events } = await h.submit('write a file')
    expect(end.reason).toBe('completed')
    expect(types(events).filter((type) => type === 'compact')).toHaveLength(2)
    expect(h.sent(4)).toContain('SUMMARY of the work')
    await h.submit('next')
  })

  contract('malformed arguments', {
    replies: [
      calls(['Write', '{"path": "a.txt", "content": '], ['Read', '["a.txt"]'], ['Glob', ''], ['Glob', { pattern: '*' }]),
      done, done,
    ],
  }, async (h) => {
    expect((await h.submit('go')).end.reason).toBe('completed')
    expect(h.sent(1)).toContain('The tool did not run')
    await h.resume()
    await h.submit('next')
  })

  for (const kind of ['cancel', 'interrupt'] as const) {
    for (const [what, partial] of [['text', { text: 'partial' }], ['a tool call', write('a.txt')]] as const) {
      describe(`${kind} while ${what} streams, then resume`, () => {
        for (const vendor of vendors) {
          test(vendor, async () => {
            let stop = (): void => {}
            const replies: Reply[] = [write('b.txt'), { ...partial, hang: () => stop() }, done, done]
            await withHarness({ vendor, replies }, async (h) => {
              stop = () => h.engine.abort(kind)
              const { end } = await h.submit('go')
              expect(end.reason).toBe(kind === 'cancel' ? 'cancelled' : 'aborted')
              await h.submit('go on in the same process')
              await h.resume()
              await h.submit('go on in a new process')
              expect(h.vendors.requests).toHaveLength(4)
            })
          })
        }
      })
    }
  }

  contract('interrupt while a tool runs, then resume', {
    replies: [calls(['Glob', { pattern: '*' }], ['Interrupt', {}], ['Write', { path: 'a', content: 'b' }]), done],
  }, async (h) => {
    expect((await h.submit('go')).end.reason).toBe('aborted')
    await h.resume()
    expect((await h.submit('go on')).end.reason).toBe('completed')
    expect(h.sent(1)).toContain('aborted: the turn was interrupted')
  })

  describe('steering and a queued prompt during a turn', () => {
    for (const vendor of vendors) {
      test(vendor, async () => {
        let engine: WireHarness['engine'] | undefined
        const script: Reply[] = [write('a.txt'), calls(['Snap', {}]), done, done, done]
        const queued = ['also check the docs']
        await withHarness({
          vendor,
          engine: { drainQueued: () => queued.shift() },
          replies: (_request, index) => {
            if (index < 3) engine?.enqueueSteer(`steer ${index}`)
            return script[index] ?? done
          },
        }, async (h) => {
          engine = h.engine
          await h.submit('go')
          for (const text of ['also check the docs', 'steer 0', 'steer 1']) expect(h.sent(2)).toContain(text)
          await h.submit('next')
          expect(h.sent(3)).toContain('steer 2')
          await h.resume()
          await h.submit('last')
        })
      })
    }
  })

  test('a conversation that moves between the vendors', () =>
    withHarness({ vendor: 'chat', replies: Array.from({ length: 4 }, () => [write('a.txt'), done]).flat() }, async (h) => {
      for (const vendor of ['anthropic', 'responses', 'chat'] as const) {
        await h.submit('go')
        await h.switchVendor(vendor)
      }
      await h.submit('go')
      expect(new Set(h.vendors.requests.map((request) => request.vendor)).size).toBe(3)
    }))
})

// RAVEN_WIRE_SEED and RAVEN_WIRE_CASES choose other conversations, or more of them.
const firstSeed = Number(process.env.RAVEN_WIRE_SEED ?? 1)
const cases = Number(process.env.RAVEN_WIRE_CASES ?? (process.env.RAVEN_WIRE_SEED === undefined ? 24 : 1))

test('random conversations', async () => {
  for (let seed = firstSeed; seed < firstSeed + cases; seed++) await runSeed(seed)
}, 60_000 + cases * 1_000)

// The adapters drop the vendor's reasoning. The request is still accepted, but the documentation asks for the blocks
// back while a tool round is open. The loop would have to store them, as it does for the ChatGPT plan.
describe('reasoning goes back with the tool results', () => {
  const replies: Reply[] = [{ thinking: 'plan', ...write('a.txt') }, done]

  // https://platform.claude.com/docs/en/build-with-claude/thinking/reference/tool-use#blocks-to-send-back
  test.todo('anthropic', () => withHarness({ vendor: 'anthropic', replies }, async (h) => {
    await h.submit('go')
    expect(h.sent(1)).toContain('"type":"thinking","thinking":"plan","signature":"sig_')
  }))

  // https://developers.openai.com/api/docs/guides/function-calling
  test.todo('responses', () => withHarness({ vendor: 'responses', replies }, async (h) => {
    await h.submit('go')
    expect(h.sent(1)).toContain('"type":"reasoning"')
  }))
})

// The Messages API refuses an empty text block, so an empty prompt ends in a 400. Whether the engine should refuse
// such a prompt or the hosts should is open.
test.todo('an empty prompt', () => withHarness({ vendor: 'anthropic', replies: [done] }, async (h) => {
  await h.submit('')
}))
