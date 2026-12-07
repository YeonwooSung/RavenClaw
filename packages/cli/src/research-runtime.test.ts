import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createMemoryStore,
  defaultConfig,
  getModelProfile,
  bashTool,
  openRavenclawLog,
  openResearchStore,
  type Provider,
  type ProviderChunk,
} from '@ravenclaw/core'
import { bootCli, openEngine } from './engine'
import { runResearchCommand } from './research-command'
import {
  createSessionResearch,
  lastSessionResearchError,
  sessionResearchEnabled,
} from './research-runtime'

const FLAG = 'RAVENCLAW_EXPERIMENT_SESSION_COLLECT'
let home: string
let originalFlag: string | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'raven-research-runtime-'))
  originalFlag = process.env[FLAG]
  delete process.env[FLAG]
})

afterEach(() => {
  if (originalFlag === undefined) delete process.env[FLAG]
  else process.env[FLAG] = originalFlag
  rmSync(home, { recursive: true, force: true })
})

test('requires exact true and honors even an empty process override', () => {
  expect(sessionResearchEnabled(home)).toBe(false)
  writeFileSync(join(home, '.env'), `${FLAG}=true\n`)
  expect(sessionResearchEnabled(home)).toBe(true)
  for (const value of ['', 'false', 'TRUE', '1']) {
    process.env[FLAG] = value
    expect(sessionResearchEnabled(home)).toBe(false)
  }
  writeFileSync(join(home, '.env'), `${FLAG}=false\n`)
  process.env[FLAG] = 'true'
  expect(sessionResearchEnabled(home)).toBe(true)
})

test('only TUI boot opts into research from the home configuration', async () => {
  const previousRavenHome = process.env.RAVENCLAW_HOME
  process.env.RAVENCLAW_HOME = home
  try {
    writeFileSync(join(home, 'config.yaml'), 'provider: ollama\n')
    writeFileSync(join(home, '.env'), `${FLAG}=true\n`)
    const options = { flags: {}, createSession: false, access: { admitted: false } } as const
    const tui = await bootCli({ ...options, lockHolder: 'tui' })
    const headless = await bootCli({ ...options, surface: 'headless', lockHolder: 'exec' })
    expect(tui.sessionResearch?.enabled).toBe(true)
    expect(headless.sessionResearch).toBeUndefined()
  } finally {
    if (previousRavenHome === undefined) delete process.env.RAVENCLAW_HOME
    else process.env.RAVENCLAW_HOME = previousRavenHome
  }
})

test('reports collection failures without leaking errors or preventing subsequent turns', () => {
  const path = join(home, 'research.db')
  mkdirSync(path, { recursive: true })
  const log = openRavenclawLog(home)
  const runtime = createSessionResearch({ enabled: true, projectCwd: () => home, path, logError: log.write })
  try {
    runtime.prepare()
    expect(runtime.startTurn({
      sessionId: 'session', turnId: 'failed', requestMessageId: 'request', startedAt: Date.now(),
    })).toBeUndefined()
    expect(runtime.takeWarning()).toContain('Session research recording failed')
    expect(lastSessionResearchError(home)).toBe(true)

    rmSync(path, { recursive: true })
    const now = Date.now()
    runtime.prepare()
    const handle = runtime.startTurn({
      sessionId: 'session', turnId: 'recovered', requestMessageId: 'request', startedAt: now,
    })
    expect(handle).toBeDefined()
    if (handle) runtime.finishTurn(handle, 'completed', now)
    const reader = openResearchStore(path, { create: false })
    try {
      expect(reader?.report(now).endReasons).toEqual({ completed: 1 })
    } finally {
      reader?.close()
    }
    expect(runtime.takeWarning()).toBeUndefined()
  } finally {
    runtime.close()
    log.close()
  }
})

test('records typed events through the CLI engine and clears earlier collection when disabled', async () => {
  const path = join(home, 'research.db')
  const store = createMemoryStore()
  const defaultValues = defaultConfig()
  const profile = getModelProfile(defaultValues.model)
  const provider: Provider = {
    id: 'research-runtime-test',
    apiMode: 'openai_compat',
    profile: () => profile,
    async *stream() {
      yield { type: 'thinking_delta', text: 'private reasoning' }
      yield { type: 'text_delta', text: 'private response' }
      yield { type: 'stop', reason: 'stop' }
    },
  }
  const options = {
    cwd: home,
    config: { ...defaultValues, home, profile, env: {} },
    provider,
    store,
    askUser: async () => 'deny' as const,
    tools: [],
  }
  const consumeTurn = async (engine: Awaited<ReturnType<typeof openEngine>>['engine']) => {
    const stream = engine.submitMessage('private user request')
    while (true) {
      const next = await stream.next()
      if (next.done) {
        expect(next.value.reason).toBe('completed')
        return
      }
    }
  }

  const off = await openEngine({ ...options, sessionResearch: { enabled: false, path } })
  try {
    await consumeTurn(off.engine)
    expect(existsSync(path)).toBe(false)
  } finally {
    await off.engine.close()
  }

  const on = await openEngine({ ...options, sessionResearch: { enabled: true, path } })
  const session = on.engine.session
  try {
    await consumeTurn(on.engine)
    const db = new Database(path, { readonly: true })
    try {
      const turns = db.query('SELECT * FROM turns').all()
      expect(turns).toEqual([expect.objectContaining({
        session_id: session.id, end_reason: 'completed',
      })])
      const attempts = db.query('SELECT model, outcome FROM model_attempts').all()
      expect(attempts).toEqual([{ model: profile.id, outcome: 'completed' }])
      expect(JSON.stringify({ turns, attempts })).not.toContain('private')
      expect(JSON.stringify(turns)).not.toContain(home)
    } finally {
      db.close()
    }
  } finally {
    await on.engine.close()
  }

  const reopened = await openEngine({ ...options, session, sessionResearch: { enabled: false, path } })
  try {
    expect((await reopened.engine.clearKeepId()).ok).toBe(true)
    const reader = openResearchStore(path, { create: false })
    try {
      expect(reader?.report(0).startedTurns).toBe(0)
    } finally {
      reader?.close()
    }
  } finally {
    await reopened.engine.close()
  }
})

test.each(['prepare', 'close'] as const)('retries failed research end writes on %s', (retry) => {
  const path = join(home, 'research.db')
  const runtime = createSessionResearch({ enabled: true, projectCwd: () => home, path, logError() {} })
  runtime.prepare()
  const db = new Database(path)
  try {
    const now = Date.now()
    const handle = runtime.startTurn({ sessionId: 'session', turnId: 'turn', requestMessageId: 'request', startedAt: now })!
    db.run(`CREATE TRIGGER reject_end BEFORE UPDATE OF ended_at ON turns
      BEGIN SELECT RAISE(ABORT, 'test end write failure'); END`)
    runtime.finishTurn(handle, 'completed', now + 1)
    expect(runtime.takeWarning()).toContain('Session research recording failed')
    expect(db.query('SELECT ended_at FROM turns').get()).toEqual({ ended_at: null })
    db.run('DROP TRIGGER reject_end')
    runtime[retry]()
    expect(db.query('SELECT end_reason, ended_at FROM turns').get()).toEqual({ end_reason: 'completed', ended_at: now + 1 })
  } finally {
    runtime.close()
    db.close()
  }
})

test('new CLI turns report denied Bash repeats and an abandoned turn without storing command text', async () => {
  const path = join(home, 'research.db')
  const store = createMemoryStore()
  const config = defaultConfig()
  const profile = getModelProfile(config.model)
  const command = 'private test command'
  const scripts: ProviderChunk[][] = [
    ...Array.from({ length: 6 }, (_, index): ProviderChunk[] => [
      { type: 'tool_call', id: `bash-${index}`, name: 'Bash', input: { command } },
      { type: 'stop', reason: 'tool_use' },
    ]),
    [
      { type: 'text_delta', text: 'I could not run the command without approval.' },
      { type: 'stop', reason: 'end' },
    ],
  ]
  const provider: Provider = {
    id: 'research-runtime-test',
    apiMode: 'openai_compat',
    profile: () => profile,
    async *stream() { yield* scripts.shift() ?? [] },
  }
  let prompts = 0
  const { engine } = await openEngine({
    cwd: home, config: { ...config, home, profile, env: {} }, provider, store,
    askUser: async () => { prompts += 1; return 'deny' },
    tools: [bashTool],
    sessionResearch: { enabled: true, path },
  })
  try {
    const turn = engine.submitMessage('run the command')
    let next = await turn.next()
    while (!next.done) next = await turn.next()
    expect(next.value).toEqual({ reason: 'tool_stalled' })
    expect(prompts).toBe(1)
    const abandoned = engine.submitMessage('abandon this turn')
    expect((await abandoned.next()).value).toMatchObject({ type: 'round_start' })
    await abandoned.return({ reason: 'aborted' })

    const report = runResearchCommand('report', { path, home })
    expect(report.code).toBe(0)
    expect(report.text).toContain('End unknown: 0')
    expect(report.text).toContain('Engine end reasons: aborted 1, tool_stalled 1')
    expect(report.text).toContain('Tool outcomes: permission_repeat_blocked 5, permission_user_denied 1')
    const db = new Database(path, { readonly: true })
    try {
      expect(JSON.stringify(db.query('SELECT * FROM tool_results').all())).not.toContain(command)
    } finally {
      db.close()
    }
  } finally {
    await engine.close()
  }
})
