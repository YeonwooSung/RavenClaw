import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultCompactPolicy } from '../compact/policy'
import { createSessionEngine } from '../loop/session-engine'
import type { Message, ModelProfile, Provider, RoundEnd, SessionEngine, SessionRecord, SessionStore, Tool } from '../types'
import { createMemoryStore } from './memory-store'
import { createSqliteStore } from './sqlite-store'

// These tests start dozens of git processes, which a busy machine runs slowly.
const SLOW = 60_000
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'raven-rewind-compact-')))
  dirs.push(dir)
  return dir
}

const stores: Array<[string, () => SessionStore]> = [
  ['memory', () => createMemoryStore()],
  ['sqlite', () => createSqliteStore(join(temp(), 'state.db'))],
]

const model: ModelProfile = {
  id: 'dummy', contextWindow: 200_000, reserveOutputTokens: 4_000, inputUsdPerMTok: 0, outputUsdPerMTok: 0,
  cacheReadUsdPerMTok: 0, cacheWriteUsdPerMTok: 0, supportsThinking: false,
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

const step: Tool = {
  name: 'Step',
  description: 'step',
  inputSchema: { type: 'object' },
  parse: (value) => ({ ok: true, value }),
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  checkPermissions: async () => ({ behavior: 'allow', reason: 'mode' }),
  execute: async () => 'ok',
}

/** `calls`: tool rounds of the turn. `overflowAt`: the request that the provider refuses once. */
interface Plan { calls?: number; overflowAt?: number; abortAt?: number }

interface Setup {
  store: SessionStore
  engine: SessionEngine
  id: string
  cwd: string
  base: string
  turn(text: string, plan?: Plan): Promise<{ end: RoundEnd; compacted: boolean }>
  rows(): Promise<Message[]>
  resume(): Promise<void>
  /** Everything a refused rewind may not change. */
  state(): Promise<unknown>
}

async function setup(open: () => SessionStore, job: boolean, protectLastMessages = 3): Promise<Setup> {
  const cwd = temp()
  let base = ''
  if (job) {
    git(cwd, 'init', '-q', '-b', 'main')
    git(cwd, 'config', 'user.email', 'test@example.com')
    git(cwd, 'config', 'user.name', 'Test')
    git(cwd, 'config', 'commit.gpgsign', 'false')
    writeFileSync(join(cwd, '.gitignore'), '.ravenclaw\n')
    git(cwd, 'add', '-A')
    git(cwd, 'commit', '-qm', 'base')
    git(cwd, 'checkout', '-qb', 'raven/x')
    base = git(cwd, 'rev-parse', 'HEAD')
  }
  const store = open()
  const id = `compacted-${crypto.randomUUID()}`
  const session: SessionRecord = {
    id, createdAt: 1, updatedAt: 1, cwd, model: 'dummy', permissionMode: 'default', compactGeneration: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, funding: 'byok',
    ...(job ? { job: { baseBranch: 'main', shadowBranch: 'raven/x', baseCommitSha: base, worktreePath: cwd }, jobAutoCommit: true } : {}),
  }
  await store.createSession(session)
  let plan: Plan = {}
  let request = 0
  let calls = 0
  const start = (record: SessionRecord, messages: Message[]) => {
    const provider: Provider = {
      id: 'fake', apiMode: 'openai_compat', profile: () => model,
      async *stream() {
        request += 1
        if (request === plan.overflowAt) throw Object.assign(new Error('prompt is too long'), { status: 400, retryable: false })
        if (request === plan.abortAt) t.engine.abort('interrupt')
        if (request <= (plan.calls ?? 0) + (plan.overflowAt === undefined ? 0 : 1)) {
          calls += 1
          yield { type: 'tool_call', id: `call_${calls}`, name: 'Step', input: { calls } }
          yield { type: 'stop', reason: 'tool_use' }
          return
        }
        yield { type: 'text_delta', text: 'done' }
        yield { type: 'stop', reason: 'end' }
      },
    }
    return createSessionEngine({
      session: record, messages, provider, store, tools: [step], model, maxRounds: 50, bare: true,
      compact: { ...defaultCompactPolicy(), protectLastMessages },
      askUser: async () => 'allow', projectTrust: { root: cwd, trusted: true },
    })
  }
  const t: Setup = {
    store, id, cwd, base,
    engine: await start(session, []),
    async turn(text, next = {}) {
      plan = next
      request = 0
      if (job) writeFileSync(join(cwd, `${text.replaceAll(' ', '-')}.txt`), text)
      let compacted = false
      const stream = t.engine.submitMessage(text)
      while (true) {
        const item = await stream.next()
        if (item.done) return { end: item.value, compacted }
        if (item.value.type === 'compact') compacted = true
      }
    },
    rows: async () => (await store.loadSession(id)).messages,
    async resume() {
      const loaded = await store.loadSession(id)
      t.engine = await start(loaded.session, loaded.messages)
    },
    async state() {
      const { session: row, messages } = await store.loadSession(id)
      return {
        ids: messages.map((msg) => msg.id), generation: row.compactGeneration, job: row.job, jobError: row.jobError,
        ...(job ? {
          head: git(cwd, 'rev-parse', 'HEAD'), status: git(cwd, 'status', '--porcelain'),
          refs: git(cwd, 'for-each-ref', 'refs/raven'),
        } : {}),
      }
    },
  }
  return t
}

async function expectRefused(t: Setup, notice: string): Promise<void> {
  const before = await t.state()
  const result = await t.engine.rewindLast()
  expect(result).toEqual({ ok: false, notice: expect.stringContaining(notice) })
  expect(await t.state()).toEqual(before)
}

/** Removes the marks, as if the released version had written the rows. */
function withoutMarks(store: SessionStore): void {
  const splice = store.spliceCompactPath.bind(store)
  store.spliceCompactPath = (id, opts) => splice(id, {
    ...opts,
    inserted: opts.inserted.map((msg) => msg.role === 'user'
      ? { ...msg, blocks: [{ type: 'text', text: opts.summaryText }] }
      : msg),
  })
}

const SUMMARISED = 'compaction summarized the start of this turn'
const NO_COMMIT = 'no known commit'

for (const [name, open] of stores) {
  for (const job of [false, true]) {
    for (const resume of [false, true]) {
      for (const released of resume ? [false, true] : [false]) {
        const label = [name, job ? 'job' : 'chat', resume ? 'after a resume' : 'live', ...(released ? ['rows of the released version'] : [])]
        test(`a turn whose start was summarised is not rewound: ${label.join(', ')}`, async () => {
          const t = await setup(open, job)
          if (released) withoutMarks(t.store)
          await t.turn('one')
          await t.turn('two')
          const { end, compacted } = await t.turn('three', { calls: 4, overflowAt: 4 })
          expect([end.reason, compacted]).toEqual(['completed', true])
          if (resume) await t.resume()
          await expectRefused(t, SUMMARISED)
          await t.turn('four')
          expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'four' })
          await expectRefused(t, SUMMARISED)
        }, SLOW)
      }
    }
  }

  describe(`job rewind after a compaction on the ${name} store`, () => {
    test('a short turn after an interrupted one goes back to the last checkpoint, also one that was summarised', async () => {
      const t = await setup(open, true)
      await t.turn('one')
      await t.turn('two')
      const two = git(t.cwd, 'rev-parse', 'HEAD')
      const { end, compacted } = await t.turn('three', { calls: 6, overflowAt: 4, abortAt: 6 })
      expect([end.reason, compacted]).toEqual(['aborted', true])
      for (const resume of [false, true]) {
        if (resume) await t.resume()
        // The checkpoint also has to survive a compaction of the summary itself.
        if (resume) await t.engine.compactNow()
        await t.turn('four')
        expect(git(t.cwd, 'rev-parse', 'HEAD')).not.toBe(two)
        const result = await t.engine.rewindLast()
        expect(result).toMatchObject({ ok: true, droppedText: 'four' })
        expect(git(t.cwd, 'rev-parse', 'HEAD')).toBe(two)
      }
    }, SLOW)

    test('refuses when the summary has no checkpoint and the branch has commits', async () => {
      const t = await setup(open, true)
      withoutMarks(t.store)
      await t.turn('one')
      await t.turn('two')
      await t.turn('three', { calls: 6, overflowAt: 4, abortAt: 6 })
      await t.resume()
      await t.turn('four')
      await expectRefused(t, NO_COMMIT)
    }, SLOW)

    test('goes back to the base commit when the branch has no commits', async () => {
      const t = await setup(open, true)
      await t.turn('one', { calls: 4, overflowAt: 4, abortAt: 5 })
      expect(git(t.cwd, 'rev-parse', 'HEAD')).toBe(t.base)
      t.engine.session.jobAutoCommit = false
      await t.turn('two')
      expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'two' })
      expect(git(t.cwd, 'rev-parse', 'HEAD')).toBe(t.base)
    }, SLOW)

    test('after /clear, commits of the cleared conversation stay', async () => {
      const t = await setup(open, true)
      await t.turn('one')
      expect((await t.engine.clearKeepId()).ok).toBe(true)
      await expectRefused(t, NO_COMMIT)
      await t.turn('two')
      const two = git(t.cwd, 'rev-parse', 'HEAD')
      await expectRefused(t, NO_COMMIT)
      await t.turn('three')
      expect((await t.engine.rewindLast()).ok).toBe(true)
      expect(git(t.cwd, 'rev-parse', 'HEAD')).toBe(two)
    }, SLOW)

    test('without a compaction the first turn goes back to the base commit', async () => {
      const t = await setup(open, true)
      await t.turn('one')
      await t.turn('two')
      expect((await t.engine.rewindLast()).ok).toBe(true)
      expect((await t.engine.rewindLast()).ok).toBe(true)
      expect(git(t.cwd, 'rev-parse', 'HEAD')).toBe(t.base)
      expect(existsSync(join(t.cwd, 'one.txt'))).toBe(false)
    }, SLOW)

    test('a worktree that is gone is named as the reason', async () => {
      const t = await setup(open, true)
      await t.turn('one')
      const before = await t.rows()
      rmSync(t.cwd, { recursive: true })
      expect(await t.engine.rewindLast()).toEqual({ ok: false, notice: expect.stringContaining('not a git worktree') })
      expect(await t.rows()).toEqual(before)
    }, SLOW)

    test('a target that is gone changes nothing, and the session goes on', async () => {
      const t = await setup(open, true)
      await t.turn('one')
      await t.turn('two')
      const gone = '0123456789012345678901234567890123456789'
      for (const msg of await t.store.loadMessages!(t.id)) {
        if (msg.role !== 'assistant' || !msg.checkpoint) continue
        await t.store.persistAssistant(t.id, { ...msg, checkpoint: { ...msg.checkpoint, commitSha: gone } })
      }
      await t.resume()
      await expectRefused(t, `commit ${gone.slice(0, 12)} is gone`)
      expect((await t.turn('three')).end.reason).toBe('completed')
    }, SLOW)
  })

  test(`a first prompt that equals a summary of another part is still a prompt: ${name}`, async () => {
    const t = await setup(open, false, 1)
    await t.turn('go')
    await t.turn('go')
    await t.engine.compactNow()
    await t.turn('go')
    await t.resume()
    expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'go' })
    await t.engine.clearKeepId()
    await t.turn('go')
    await t.resume()
    expect(await t.engine.rewindLast()).toMatchObject({ ok: true, droppedText: 'go' })
  })
}
