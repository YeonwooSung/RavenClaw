import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildSystemParts,
  createSessionEngine,
  createSqliteStore,
  defaultCompactPolicy,
  getModelProfile,
  resumeSession,
  SHARED_WITH_BRANCH,
  type CompactPolicy,
  type ModelProfile,
  type RoundEnd,
  type SessionEngine,
  type SessionEngineOptions,
  type SessionRecord,
  type SessionStore,
  type StreamEvent,
  type Tool,
} from '@ravenclaw/core'
import { createSessionTools } from './index.ts'
import { PrefixCheck } from './wire-contract-prefix.ts'
import { MockVendors, VENDORS, type Reply, type VendorName, type WireRequest } from './wire-contract-vendor.ts'

export type Script = Reply[] | ((request: WireRequest, index: number) => Reply)

export interface HarnessOptions {
  vendor: VendorName
  replies: Script
  compact?: Partial<CompactPolicy>
  contextWindow?: number
  tools?: Tool[]
  /** Run by the shell on the Stop event. Its output is the hook's answer. */
  stopHook?: string
  engine?: Partial<SessionEngineOptions>
}

export interface TurnResult {
  end: RoundEnd
  events: StreamEvent[]
}

const LOCK = 'wire-contract'

/** The store refuses such a compaction on purpose. */
export function isBranchRefusal(message: string): boolean {
  return message.includes(SHARED_WITH_BRANCH)
}

export function tool(name: string, execute: Tool['execute']): Tool {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
    parse: (input) => ({ ok: true, value: input }),
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    checkPermissions: async () => ({ behavior: 'allow', reason: 'mode' }),
    execute,
  }
}

/** The real loop, store, tools and adapters. Only `fetch` is not real. */
export class WireHarness {
  readonly vendors: MockVendors
  readonly prefix: PrefixCheck
  readonly root = mkdtempSync(join(tmpdir(), 'raven-wire-'))
  readonly cwd = join(this.root, 'work')
  engine!: SessionEngine
  store!: SessionStore & { close(): void }
  private session!: SessionRecord
  private vendor: VendorName
  /** The text of the overflow that the script sent in this turn. */
  private overflowText: string | undefined
  /** Whether a reply was cut off. Its text is not stored. */
  private lostReply = false
  private readonly realFetch = globalThis.fetch
  private readonly realHome = process.env.RAVENCLAW_HOME
  private readonly realNow = Date.now

  private constructor(private readonly options: HarnessOptions) {
    this.vendor = options.vendor
    const { replies } = options
    this.prefix = new PrefixCheck(options.contextWindow !== undefined)
    this.vendors = new MockVendors((request, index) => {
      const reply = typeof replies === 'function' ? replies(request, index) : replies[index]
      if (reply?.overflow) this.overflowText = VENDORS[request.vendor].overflowText
      if (reply) return reply
      this.vendors.problems.push(`request ${index} was not expected`)
      return { text: 'unexpected' }
    }, this.prefix)
  }

  static async open(options: HarnessOptions): Promise<WireHarness> {
    const harness = new WireHarness(options)
    mkdirSync(join(harness.cwd, '.ravenclaw'), { recursive: true })
    process.env.RAVENCLAW_HOME = join(harness.root, 'home')
    globalThis.fetch = harness.vendors.fetch as typeof fetch
    // Two rows never get the same time, so a seed gives the same conversation on every run.
    let last = 0
    Date.now = () => (last = Math.max(harness.realNow.call(Date), last + 1))
    if (options.stopHook !== undefined) {
      const hooks = { Stop: [{ command: options.stopHook }] }
      writeFileSync(join(harness.cwd, '.ravenclaw', 'hooks.json'), JSON.stringify(hooks))
    }
    harness.session = {
      id: `wire-${crypto.randomUUID()}`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      cwd: harness.cwd,
      model: VENDORS[options.vendor].model,
      permissionMode: 'acceptEdits',
      compactGeneration: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      funding: 'byok',
    }
    harness.openStore()
    await harness.store.createSession(harness.session)
    await harness.start([])
    return harness
  }

  private openStore(): void {
    this.store = createSqliteStore(join(this.root, 'state.db')) as SessionStore & { close(): void }
    // After an overflow the loop reports only the overflow, so a compaction that cannot be stored shows only here.
    const splice = this.store.spliceCompactPath.bind(this.store)
    this.store.spliceCompactPath = async (...args) => {
      try {
        const result = await splice(...args)
        this.prefix.allow('compaction')
        return result
      } catch (error) {
        if (!isBranchRefusal(String(error))) this.vendors.problems.push(`a compaction could not be stored: ${String(error)}`)
        throw error
      }
    }
  }

  private profile(): ModelProfile {
    const { contextWindow } = this.options
    return getModelProfile(VENDORS[this.vendor].model, contextWindow === undefined ? undefined : { contextWindow })
  }

  private async start(messages: SessionEngineOptions['messages'] & object): Promise<void> {
    await this.store.acquireSessionLock(this.session.id, { holderId: LOCK, holderName: 'sdk' })
    const provider = VENDORS[this.vendor].provider()
    const compact = { ...defaultCompactPolicy(), ...this.options.compact }
    const model = this.profile()
    const askUser = async () => 'allow' as const
    this.engine = await createSessionEngine({
      session: this.session,
      messages,
      provider,
      store: this.store,
      compact,
      model,
      maxRounds: 20,
      askUser,
      system: buildSystemParts({ cwd: this.cwd, permissionMode: 'acceptEdits' }),
      sessionLock: { holderId: LOCK },
      projectTrust: { root: this.cwd, trusted: true },
      ...this.options.engine,
      tools: [
        ...createSessionTools({ store: this.store, provider, compact, model, askUser, childMaxRounds: 5 }),
        tool('Snap', async () => 'IMAGE::image/png::iVBORw0KGgo='),
        tool('Interrupt', async (_input, ctx) => {
          this.engine.abort('interrupt')
          ctx.signal.throwIfAborted()
          return 'not interrupted'
        }),
        ...(this.options.tools ?? []),
      ],
    })
    const { branchAt, rewindLast, clearKeepId } = this.engine
    this.engine.branchAt = (...args) => {
      this.prefix.allow('branch')
      return branchAt.apply(this.engine, args)
    }
    this.engine.rewindLast = (...args) => {
      this.prefix.allow('rewind')
      return rewindLast.apply(this.engine, args)
    }
    this.engine.clearKeepId = (...args) => {
      this.prefix.allow('/clear')
      return clearKeepId.apply(this.engine, args)
    }
  }

  /**
   * Runs one turn. A model error fails the test, since the adapter can refuse a request before it is sent, and so
   * does a compaction that fails, since the turn goes on without it.
   */
  async submit(text: string): Promise<TurnResult> {
    this.overflowText = undefined
    const events: StreamEvent[] = []
    const stream = this.engine.submitMessage(text)
    while (true) {
      const next = await stream.next()
      if (!next.done) {
        const event = next.value
        events.push(event)
        if (event.type === 'status' && event.message.startsWith('compaction failed:') && !isBranchRefusal(event.message)) {
          this.vendors.problems.push(`the turn "${text}": ${event.message}`)
        }
        continue
      }
      const end = next.value
      if (end.reason === 'aborted' || end.reason === 'cancelled') this.lostReply = true
      if (end.reason === 'model_error') {
        const error = String(end.error)
        if (this.overflowText === undefined || !error.includes(this.overflowText)) {
          this.vendors.problems.push(`the turn "${text}" ended with a model error: ${error}`)
        }
      }
      if (end.reason === 'persist_failed' || end.reason === 'results_persist_failed') {
        this.vendors.problems.push(`the turn "${text}" could not be saved: ${String(end.error)}`)
      }
      return { end, events }
    }
  }

  /** Continues from the database alone, as a new process does. */
  async resume(): Promise<void> {
    this.prefix.resumed(this.lostReply)
    this.lostReply = false
    await this.engine.close()
    this.store.close()
    this.openStore()
    await this.store.acquireSessionLock(this.session.id, { holderId: LOCK, holderName: 'sdk' })
    const loaded = await resumeSession(this.store, this.session.id, { lockHolderId: LOCK })
    this.session = loaded.session
    await this.start(loaded.messages)
  }

  async switchVendor(vendor: VendorName): Promise<void> {
    this.vendor = vendor
    await this.engine.setModel(this.profile(), VENDORS[vendor].provider())
  }

  /** The conversation part of a request, as text to search. */
  sent(index: number): string {
    const body = this.vendors.requests.at(index)?.body
    return JSON.stringify(body?.messages ?? body?.input ?? null)
  }

  /** The stored conversation, one line per row. */
  async rows(): Promise<string[]> {
    const { messages } = await this.store.loadSession(this.session.id)
    return messages.map((row) => {
      const parts = row.blocks.map((block) =>
        block.type === 'text' ? block.text.trim().slice(0, 60) : block.type === 'tool_use' ? `<${block.name}>` : `<${block.type}>`)
      return `${row.role}: ${parts.join(' ')}`
    })
  }

  dispose(): void {
    globalThis.fetch = this.realFetch
    Date.now = this.realNow
    if (this.realHome === undefined) delete process.env.RAVENCLAW_HOME
    else process.env.RAVENCLAW_HOME = this.realHome
    this.store.close()
    rmSync(this.root, { recursive: true, force: true })
  }
}

/** Runs `body` and reports broken rules first, since they are often why something else failed. */
export async function withHarness(options: HarnessOptions, body: (harness: WireHarness) => Promise<void>): Promise<void> {
  const harness = await WireHarness.open(options)
  try {
    let failure: { error: unknown } | undefined
    try {
      await body(harness)
    } catch (error) {
      failure = { error }
    }
    harness.vendors.assertClean()
    if (failure) throw failure.error
  } finally {
    await harness.engine.close()
    harness.dispose()
  }
}
