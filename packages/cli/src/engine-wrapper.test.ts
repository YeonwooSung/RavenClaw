import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createMemoryStore,
  createSessionEngine,
  defaultCompactPolicy,
  loadConfig,
  type Message,
  type SessionEngine,
} from '@ravenclaw/core'
import { bootCli, createAskBridge, newSessionRecord, openEngine, providerFromConfig, type CliRuntime } from './engine'
import { handleSlashCommand } from './commands'
import { dispatchSharedSlash } from './slash/dispatch'

const home = mkdtempSync(join(tmpdir(), 'raven-wrapper-'))
const saved = { ...process.env }

beforeAll(() => {
  process.env.HOME = home
  process.env.RAVENCLAW_HOME = join(home, '.ravenclaw')
  process.env.ANTHROPIC_API_KEY = 'sk-ant-dummy'
})

afterAll(() => {
  for (const key of ['HOME', 'RAVENCLAW_HOME', 'ANTHROPIC_API_KEY'] as const) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  rmSync(home, { recursive: true, force: true })
})

describe('CLI engine wrapper', () => {
  test('bootCli exposes every member of the engine it wraps', async () => {
    const runtime = await bootCli({ flags: { provider: 'anthropic', bare: true, cwd: home } })
    const session = newSessionRecord({
      cwd: home,
      model: runtime.config.model,
      permissionMode: 'default',
    })
    const store = createMemoryStore()
    await store.createSession(session)
    const inner = await createSessionEngine({
      session,
      store,
      provider: runtime.provider,
      model: runtime.config.profile,
      compact: defaultCompactPolicy(),
      tools: [],
      bare: true,
      askUser: async () => 'deny',
    })
    try {
      for (const key of Object.keys(inner) as (keyof SessionEngine)[]) {
        const getter = Object.getOwnPropertyDescriptor(inner, key)?.get !== undefined
        expect({ key, present: key in runtime.engine }).toEqual({ key, present: true })
        expect({ key, type: typeof runtime.engine[key] }).toEqual({ key, type: typeof inner[key] })
        if (getter) expect(runtime.engine[key]).toBeDefined()
      }
    } finally {
      await inner.close()
      await runtime.engine.close()
      await runtime.mcpCloser?.()
    }
  })

  test('/follow and /branch work through the wrapped engine', async () => {
    const config = loadConfig({ home: join(home, '.ravenclaw'), flags: { provider: 'ollama', bare: true } })
    const provider = await providerFromConfig(config)
    provider.stream = async function* () {
      yield { type: 'text_delta', text: 'reply' }
      yield { type: 'stop', reason: 'end' }
    }
    const store = createMemoryStore()
    const ask = createAskBridge()
    const base = { config, provider, store, ask, cwd: home, lockHolderId: 'wrapper', lockHolderName: 'tui' as const }
    const { engine } = await openEngine({ ...base, askUser: ask.ask, tools: [] })
    const runtime: CliRuntime = { ...base, engine }
    const notices: string[] = []
    let branched: Message[] = []
    const run = async (line: string) => {
      const parsed = handleSlashCommand(line)
      if (parsed.type !== 'command') throw new Error(`not a command: ${line}`)
      notices.length = 0
      await dispatchSharedSlash(parsed, {
        runtime: () => runtime,
        notice: (text) => notices.push(text),
        onBranched: (messages) => {
          branched = messages
        },
        runTurn: () => {},
        writeOsc52: () => {},
      })
      return notices.join('\n')
    }
    try {
      for (const text of ['one', 'two']) {
        for await (const _ of engine.submitMessage(text)) void _
      }
      expect(await run('/follow next step')).toBe('next step')
      expect(await run('/follow')).toBe('next step')
      expect(await run('/follow clear')).toBe('no follow-up')
      expect(engine.getFollowup()).toBeNull()
      expect(await run('/branch 2')).toBe('branched at 2 assistant')
      expect(branched).toHaveLength(2)
    } finally {
      await engine.close()
    }
  })
})
