import { describe, expect, test } from 'bun:test'
import { createStructuredOutputTool, estimateUsd, getModelProfile, type Provider, type StreamEvent } from '@ravenclaw/core'
import { ProviderError } from '@ravenclaw/providers'
import { tool, withHarness, type HarnessOptions, type WireHarness } from './wire-contract-harness.ts'
import { runSeed } from './wire-contract-random.ts'
import { VENDORS, type Reply, type VendorName } from './wire-contract-vendor.ts'

const vendors: VendorName[] = ['anthropic', 'chat', 'responses']

const done: Reply = { text: 'Done. ✓ 완료' }
const calls = (...list: Array<[name: string, args: unknown]>): Reply => ({
  text: 'Working on it 🛠️',
  calls: list.map(([name, args]) => ({ name, args: typeof args === 'string' ? args : JSON.stringify(args) })),
})
const write = (path: string): Reply => calls(['Write', { path, content: 'x "quoted" 한글\n' }])
const statuses = (events: StreamEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'status' ? [event.message] : []))
let pings = 0
const ping = tool('Ping', async () => {
  pings += 1
  return 'pong'
})
const types = (events: StreamEvent[]): string[] => events.map((event) => event.type)
/** The stored order. A hint must follow the reply it answers, or the next process sends them the wrong way round. */
const roles = async (h: WireHarness): Promise<string> => (await h.rows()).map((row) => row.split(':')[0]).join(' ')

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

  contract('blank text, before a call and as a prompt', {
    replies: [{ ...write('a.txt'), text: '\n\n' }, { ...done, text: ' \n' }, done, done],
  }, async (h) => {
    await h.submit('go')
    const sent = h.vendors.requests.length
    expect(statuses((await h.submit(' ')).events)).toEqual(['empty prompt; nothing was sent'])
    expect(h.vendors.requests).toHaveLength(sent)
    await h.resume()
    await h.submit('next')
  })

  contract('verify-on-stop nudge', {
    engine: { verifyOnStop: true },
    replies: [write('a.ts'), done, done, done],
  }, async (h) => {
    const { end, events } = await h.submit('edit')
    expect(end.reason).toBe('completed_unverified')
    expect(statuses(events).filter((text) => text === 'verify on stop; retrying')).toHaveLength(2)
    expect(h.sent(-1)).toContain('no test or lint command ran')
    await h.resume()
    expect(await roles(h)).toBe('user assistant tool assistant user assistant user assistant')
  })

  contract('truncation nudge', {
    replies: [{ text: 'half', stop: 'length' }, { text: 'half of', stop: 'length' }, done, done],
  }, async (h) => {
    const { end, events } = await h.submit('explain')
    expect(end.reason).toBe('completed')
    expect(statuses(events)).toEqual(['output truncated; escalating', 'output truncated; continuing'])
    expect(h.sent(2)).toContain('cut off')
    await h.resume()
    expect(await roles(h)).toBe('user assistant user assistant')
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
    await h.resume()
    expect(await roles(h)).toBe('user assistant user assistant tool assistant')
  })

  contract('Stop hook', {
    stopHook: `echo '{"message":"Also update the changelog."}'`,
    replies: [write('a.txt'), done, done, done, done],
  }, async (h) => {
    const { events } = await h.submit('edit')
    expect(statuses(events)).toContain('stop hook; continuing')
    expect(h.sent(2)).toContain('Also update the changelog.')
    await h.resume()
    expect(await roles(h)).toBe('user assistant tool assistant user assistant')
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

  contract('a rewind after a compaction in the turn', {
    compact: { protectLastMessages: 2 },
    replies: [done, write('a.txt'), write('b.txt'), { overflow: true }, done, done, done, done],
  }, async (h) => {
    await h.submit('first question')
    expect(types((await h.submit('write two files')).events)).toContain('compact')
    for (const again of [false, true]) {
      if (again) await h.resume()
      const before = await h.rows()
      expect(await h.engine.rewindLast()).toEqual({ ok: false, notice: expect.stringContaining('cannot rewind') })
      expect(await h.rows()).toEqual(before)
      await h.submit('a short question')
      expect(await h.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'a short question' })
      expect(await h.rows()).toEqual(before)
    }
    await h.submit('next')
    expect(h.sent(-1)).not.toContain('a short question')
  })

  contract('the current prompt after two compactions in the turn', {
    compact: { protectLastMessages: 2 },
    replies: [
      done, write('a.txt'), write('b.txt'), { overflow: true }, write('c.txt'), write('d.txt'), { overflow: true },
      write('e.txt'), done, done,
    ],
  }, async (h) => {
    const task = `port the parser ${'and keep every test '.repeat(100)}END OF TASK`
    await h.submit('first question')
    const { end, events } = await h.submit(task)
    expect(end.reason).toBe('completed')
    expect(types(events).filter((type) => type === 'compact')).toHaveLength(2)
    for (let i = 1; i < h.vendors.requests.length; i++) expect(h.sent(i)).toContain(task)
    await h.resume()
    await h.submit('next')
    expect(h.sent(-1).split('END OF TASK')).toHaveLength(2)
  })

  contract('steering outlives the results it came with', {
    contextWindow: 32_000,
    compact: { protectLastMessages: 2 },
    replies: [
      calls(['Read', { path: 'a.txt' }], ['Read', { path: 'b.txt' }]), { ...calls(['Glob', { pattern: '*' }]), promptTokens: 16_000 }, done, done,
    ],
  }, async (h) => {
    for (const file of ['a.txt', 'b.txt']) await Bun.write(`${h.cwd}/${file}`, `${'word '.repeat(20)}\n`.repeat(140))
    h.engine.bindDrainQueued(() => (h.vendors.requests.length === 1 ? 'never touch prod' : undefined))
    expect((await h.submit('go')).end.reason).toBe('completed')
    expect(h.sent(1)).toContain('never touch prod')
    expect(h.sent(2)).toContain('[cleared Read output]')
    expect(h.sent(2)).toContain('never touch prod')
    await h.resume()
    await h.submit('next')
    expect(h.sent(-1)).toContain('never touch prod')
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

  contract('calls cut off by the output limit', {
    compact: { protectLastMessages: 20 },
    tools: [ping],
    replies: [
      { ...calls(['Write', '{"path": "a.txt", "content": "ha']), stop: 'length' },
      { ...calls(['Ping', '']), stop: 'length' },
      { ...calls(['Glob', { pattern: '*' }], ['Ping', '']), stop: 'length' },
      calls(['Ping', '']),
      done,
    ],
  }, async (h) => {
    pings = 0
    const { end, events } = await h.submit('go')
    expect(end.reason).toBe('completed')
    expect(statuses(events)).toEqual(['output truncated; escalating', 'output truncated; continuing'])
    expect(await Bun.file(`${h.cwd}/a.txt`).exists()).toBe(false)
    // Neither of the cut calls ran or stays in the conversation. The finished ones ran, with and without arguments.
    expect(h.sent(2)).not.toContain('Ping')
    expect(h.sent(2)).not.toContain('a.txt')
    expect(h.sent(3)).toContain('Glob')
    expect(h.sent(3)).not.toContain('Ping')
    expect(h.sent(4)).toContain('pong')
    expect(pings).toBe(1)
  })

  contract('a compaction between turns whose tail begins with a question', {
    compact: { protectLastMessages: 2 },
    replies: [done, done, done],
  }, async (h) => {
    await h.submit('first question')
    await h.submit('second question')
    await h.engine.compactNow()
    await h.resume()
    expect(await h.rows()).toEqual([
      'user: first question', 'assistant: (continuing from the summary above)', 'user: second question', 'assistant: Done. ✓ 완료',
    ])
    await h.submit('next')
  })

  test('the conversation is a growing prefix that Anthropic can cache', async () => {
    const big = 'line of text\n'.repeat(8_000)
    const reads = Array.from({ length: 4 }, () => calls(['Read', { path: 'big.txt' }], ['Glob', { pattern: '*' }]))
    const replies = [write('a.txt'), ...reads, calls(['Snap', {}], ['Read', { path: 'a.txt' }]), done, calls(['Glob', { pattern: '*' }]), done]
    await withHarness({ vendor: 'anthropic', compact: { protectLastMessages: 2 }, replies }, async (h) => {
      await Bun.write(`${h.cwd}/big.txt`, big)
      await h.submit('look around')
      await h.submit('again')
      const bodies = h.vendors.requests.map((request) => request.body as { messages: unknown[]; system: unknown; tools: unknown })
      expect(bodies).toHaveLength(9)
      const plain = (value: unknown): string => JSON.stringify(value).replaceAll(',"cache_control":{"type":"ephemeral"}', '')
      bodies.slice(1).forEach((body, i) => {
        const before = bodies[i]?.messages ?? []
        expect(plain(body.messages.slice(0, before.length))).toBe(plain(before))
        expect(plain([body.system, body.tools])).toBe(plain([bodies[i]?.system, bodies[i]?.tools]))
        // The entry that the request before this one wrote can be read at the first of the two marks.
        const marks = body.messages.flatMap((msg, at) => (JSON.stringify(msg).includes('cache_control') ? [at] : []))
        expect(marks).toEqual([before.length - 1, body.messages.length - 1])
      })
      expect(h.sent(-1)).not.toContain('[cleared')
      expect(h.sent(-1)).toContain('[truncated: output exceeds 100000 characters]')
      expect(h.prefix.rewrites).toEqual([])
    })
  })

  test('a small window that is mostly free clears no results', async () => {
    const replies = [write('a.txt'), ...Array.from({ length: 8 }, () => calls(['Read', { path: 'a.txt' }])), done]
    await withHarness({ vendor: 'anthropic', contextWindow: 32_000, compact: { protectLastMessages: 2 }, replies }, async (h) => {
      await h.submit('go')
      expect(h.prefix.rewrites).toEqual([])
    })
  })

  test('cached tokens count for the size of the context, and cost their own price', async () => {
    const replies: Reply[] = [
      done, done, { ...write('a.txt'), promptTokens: 28_000, cache: { read: 27_000, write: 900 } },
      { ...done, promptTokens: 5_000, cache: { read: 0, write: 4_900 } },
    ]
    const options: HarnessOptions = { vendor: 'anthropic', contextWindow: 32_000, compact: { protectLastMessages: 2 }, replies }
    await withHarness(options, async (h) => {
      await h.submit('first question')
      await h.submit('second question')
      const { events } = await h.submit('write a file')
      expect(types(events)).toContain('compact')
      const { usage } = h.engine.session
      expect(usage).toEqual({ input: 400, output: 80, cacheRead: 27_000, cacheWrite: 5_800 })
      // Dollars per million tokens: 2 for input, 10 for output, 0.2 for a cache read and 2.5 for a cache write.
      expect(estimateUsd(usage, getModelProfile('claude-sonnet-5'))).toBeCloseTo(0.0008 + 0.0008 + 0.0054 + 0.0145, 6)
    })
  })

  // The notes row is the first that a tail of this many rows would keep. It may not be the boundary.
  for (const [when, protectLastMessages, replies] of [
    ['asked for', 1, [done, done]],
    ['in the next turn', 2, [{ overflow: true }, done, done]],
  ] as Array<[string, number, Reply[]]>) {
    contract(`notes of a compaction, then a second one ${when}`, {
      compact: { protectLastMessages },
      replies: [
        calls(['TodoWrite', { items: [{ id: '1', text: 'check the notes', status: 'pending' }] }], ['Read', { path: 'b.txt' }]),
        done, ...replies,
      ],
    }, async (h) => {
      const notes = (rows: string[]) => rows.filter((row) => /^user: (Todos:|File b\.txt)/.test(row))
      await Bun.write(`${h.cwd}/b.txt`, 'body of b')
      await h.submit('first question')
      await h.engine.compactNow()
      const first = await h.rows()
      expect(notes(first)).toEqual(first.slice(-1))
      if (when === 'asked for') await h.engine.compactNow()
      const { end, events } = await h.submit('second question')
      expect(end.reason).toBe('completed')
      expect(types(events).includes('compact')).toBe(when !== 'asked for')
      await h.resume()
      expect(notes(await h.rows())).toHaveLength(1)
      await h.submit('next')
      // The other tail still has the Read itself, and an old result is cleared before the second compaction.
      if (when === 'asked for') expect(h.sent(-1)).toContain('body of b')
      expect(h.sent(-1)).toContain('check the notes')
    })
  }

  contract('notes after a compaction in a tool round', {
    compact: { protectLastMessages: 2 },
    replies: [
      calls(['TodoWrite', { items: [{ id: '1', text: 'check the notes', status: 'pending' }] }]), done,
      calls(['Glob', { pattern: '*' }], ['Snap', {}]), { overflow: true }, done, done,
    ],
  }, async (h) => {
    await h.submit('first question')
    await h.submit('second question')
    expect(h.sent(4)).toContain('check the notes')
    await h.resume()
    const rows = await h.rows()
    const at = rows.findIndex((row) => row.startsWith('user: Todos:'))
    expect(rows.slice(at - 3).map((row) => row.split(' ')[0])).toEqual(['assistant:', 'tool:', 'tool:', 'user:', 'assistant:'])
    await h.submit('next')
  })

  contract('a history that begins with a reply', { replies: [done, done] }, async (h) => {
    await h.store.persistAssistant(h.engine.session.id, {
      id: 'a0', role: 'assistant', blocks: [{ type: 'text', text: 'an old reply' }], createdAt: Date.now(),
    })
    await h.resume()
    await h.submit('go')
    expect(h.sent(0)).toContain('(earlier conversation omitted)')
    expect(h.sent(0)).toContain('an old reply')
    await h.submit('next')
  })

  contract('a branch at a reply whose calls have no results', {
    replies: [calls(['Glob', { pattern: '*' }], ['Snap', {}]), done, done, done],
  }, async (h) => {
    await h.submit('go')
    const { messages } = await h.store.loadSession(h.engine.session.id)
    const reply = messages.find((row) => row.role === 'assistant')
    expect((await h.engine.branchAt(reply?.id ?? '')).ok).toBe(true)
    await h.submit('another way')
    expect(h.sent(2)).toContain('incomplete: the process ended')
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

describe('the harness reports what the loop gets over', () => {
  test('a compaction that fails', async () => {
    const options: HarnessOptions = {
      vendor: 'chat', contextWindow: 32_000, compact: { protectLastMessages: 1 },
      replies: [done, { ...write('a.txt'), promptTokens: 28_000 }, done],
    }
    const run = withHarness(options, async (h) => {
      await h.submit('first')
      h.store.spliceCompactPath = async () => {
        throw new Error('boundary message not found')
      }
      await h.submit('second')
    })
    await expect(run).rejects.toThrow('the turn "second": compaction failed: boundary message not found')
  })

  test('a compaction that the store refuses', async () => {
    const run = withHarness({ vendor: 'chat', replies: [done] }, async (h) => {
      await h.submit('first')
      const path = { generation: 1, summaryText: 's', inserted: [], boundaryId: 'no such row' }
      await h.store.spliceCompactPath(h.engine.session.id, path).catch(() => undefined)
    })
    await expect(run).rejects.toThrow('a compaction could not be stored')
  })

  test('another model error in the turn of a scripted overflow', async () => {
    const real = VENDORS.chat.provider()
    let requests = 0
    const provider: Provider = {
      id: real.id,
      apiMode: real.apiMode,
      profile: (model) => real.profile(model),
      stream(request, signal) {
        requests += 1
        if (requests === 3) throw new ProviderError('the adapter refused this', { retryable: false })
        return real.stream(request, signal)
      },
    }
    const run = withHarness({
      vendor: 'chat', compact: { protectLastMessages: 1 }, engine: { provider }, replies: [done, { overflow: true }],
    }, async (h) => {
      await h.submit('first')
      await h.submit('second')
    })
    await expect(run).rejects.toThrow('the adapter refused this')
  })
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
