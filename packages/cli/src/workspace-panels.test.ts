import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { render } from 'ink'
import { createMemoryStore, loadConfig, type Message, type Provider } from '@ravenclaw/core'
import { App, type AppProps } from './app'
import { createAskBridge, newSessionRecord, type CliRuntime, openEngine, providerFromConfig } from './engine'
import { findTranscriptMatches } from './transcript-viewport'

async function withApp(
  run: (app: {
    home: string
    engine: Awaited<ReturnType<typeof openEngine>>['engine']
    frame: () => string
    press: (keys: string) => Promise<void>
    resize: (columns: number) => Promise<void>
    paint: () => Promise<void>
    store: ReturnType<typeof createMemoryStore>
    permit: ReturnType<typeof createAskBridge>['ask']
  }) => Promise<void>,
  opts?: Pick<AppProps, 'openTerminal' | 'onRuntimeChanged'> & { stream?: Provider['stream'] },
) {
  const home = mkdtempSync(join(tmpdir(), 'raven-workspace-panels-'))
  try {
    const config = loadConfig({ home, flags: { provider: 'ollama', bare: true } })
    const provider = await providerFromConfig(config)
    const { stream, ...appOptions } = opts ?? {}
    if (stream) provider.stream = stream
    const store = createMemoryStore()
    const ask = createAskBridge()
    const base = { config, provider, store, ask, cwd: home, lockHolderId: 'panels-test', lockHolderName: 'tui' as const }
    const { engine, agentActivity } = await openEngine({ ...base, askUser: ask.ask, ...(stream ? {} : { tools: [] }) })
    const input = new PassThrough()
    const ready = new Promise<void>((resolve) => input.once('raw-mode-ready', resolve))
    const stdin = Object.assign(input, {
      isTTY: true,
      setRawMode(enabled: boolean) {
        if (enabled) input.emit('raw-mode-ready')
      },
      ref() {},
      unref() {},
    }) as unknown as NodeJS.ReadStream
    const screen = Object.assign(new PassThrough(), { columns: 108, rows: 16, isTTY: true })
    let frame = ''
    screen.on('data', (chunk) => { frame = chunk.toString() })
    const initialMessages: Message[] = [{
      id: 'old-turn',
      role: 'assistant',
      blocks: [{ type: 'text', text: Array.from({ length: 30 }, (_, i) => `saved line ${i + 1}`).join('\n') }],
      createdAt: 0,
    }]
    const instance = render(createElement(App, { runtime: { ...base, engine, agentActivity }, initialMessages, ...appOptions }), {
      stdin, stdout: screen as unknown as NodeJS.WriteStream, debug: true, patchConsole: false, exitOnCtrlC: false,
    })
    const paint = () => new Promise<void>((resolve) => setImmediate(resolve))
    try {
      await ready
      await run({
        home, engine, store, paint, permit: ask.ask, frame: () => frame,
        async press(keys) {
          const consumed = new Promise<void>((resolve) => input.once('readable', resolve))
          input.write(keys)
          await consumed
          await paint()
        },
        async resize(columns) {
          screen.columns = columns
          screen.emit('resize')
          await paint()
        },
      })
    } finally {
      instance.unmount()
      await engine.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test('subagent activity streams independently and keeps the main draft and scroll position', async () => {
  let finishChild!: () => void
  const childGate = new Promise<void>((resolve) => { finishChild = resolve })
  let request = 0
  await withApp(async ({ frame, press }) => {
    try {
      await press('Delegate the review')
      await press('\r')
      for (let i = 0; i < 100 && !frame().includes('Spawn a nested agent?'); i++) await Bun.sleep(5)
      expect(frame()).toContain('Spawn a nested agent?')
      await press('y')
      for (let i = 0; i < 150 && !frame().includes('1 running'); i++) await Bun.sleep(5)
      expect(frame()).toContain('1 running')

      await press('next draft')
      await press('\x1b[5~')
      const firstLine = frame().match(/saved line \d+/)?.[0]
      expect(firstLine).toBeDefined()
      await press('\x19')
      expect(frame()).toContain('Running · Review design')
      await press('\r')
      expect(frame()).toContain('Inspect the design')
      expect(frame()).toContain('Review in progress')
      expect(frame()).not.toContain('saved line')

      await press('\x19')
      expect(frame()).toContain('next draft')
      expect(frame().match(/saved line \d+/)?.[0]).toBe(firstLine)
      expect(frame()).not.toContain('Review in progress')
      await press('\x19')
      expect(frame()).toContain('Review in progress')

      finishChild()
      for (let i = 0; i < 150 && !frame().includes('Completed · Review design'); i++) await Bun.sleep(5)
      expect(frame()).toContain('Completed · Review design')
      expect(frame()).toContain('Review complete')
      await press('\x1b')
      expect(frame()).toContain('Subagents')
      expect(frame()).toContain('Completed · Review design')
      await press('\x1b')
      expect(frame()).toContain('next draft')
    } finally {
      finishChild()
    }
  }, {
    async *stream() {
      request++
      if (request === 1) {
        yield { type: 'tool_call', id: 'agent-review', name: 'Agent', input: { prompt: 'Inspect the design', description: 'Review design' } }
        yield { type: 'stop', reason: 'tool_use' }
        return
      }
      if (request === 2) {
        yield { type: 'text_delta', text: 'Review in progress. ' }
        await childGate
        yield { type: 'text_delta', text: 'Review complete.' }
      } else {
        yield { type: 'text_delta', text: 'Main response' }
      }
      yield { type: 'stop', reason: 'end' }
    },
  })
})

test('renders a queued follow-up turn and then drains the queue typed during it', async () => {
  let request = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  await withApp(async ({ engine, frame, press, paint }) => {
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 200 && !check(); i++) {
        await Bun.sleep(5)
        await paint()
      }
      expect(check()).toBe(true)
    }
    expect(await engine.setFollowup('slot text')).toEqual({ ok: true })
    await press('first')
    await press('\r')
    await until(() => frame().includes('slot reply started'))
    expect(frame()).toContain('slot text')
    expect(engine.getFollowup()).toBeNull()
    await press('typed meanwhile')
    await press('\r')
    release()
    await until(() => frame().includes('reply 3'))
    expect(request).toBe(3)
  }, {
    async *stream() {
      request++
      if (request === 2) {
        yield { type: 'text_delta', text: 'slot reply started' }
        await gate
      } else {
        yield { type: 'text_delta', text: `reply ${request}` }
      }
      yield { type: 'stop', reason: 'end' }
    },
  })
})

async function userTexts(store: ReturnType<typeof createMemoryStore>, sessionId: string) {
  return (await store.loadSession(sessionId)).messages.flatMap((message) =>
    message.role === 'user' ? [message.blocks.map((block) => ('text' in block ? block.text : '')).join('')] : [])
}

async function waitFor(paint: () => Promise<void>, check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) {
    await Bun.sleep(5)
    await paint()
  }
  expect(check()).toBe(true)
}

test.each(['another', 'the same'])('resuming %s session during a turn leaves the follow-up for its owner', async (which) => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let started = false
  let resumed: CliRuntime | undefined
  const stream: Provider['stream'] = async function* () {
    if (!started) {
      started = true
      await gate
    }
    yield { type: 'text_delta', text: 'reply' }
    yield { type: 'stop', reason: 'end' }
  }
  await withApp(async ({ engine, store, home, frame, press, paint }) => {
    const id = engine.session.id
    const other = newSessionRecord({ cwd: home, model: engine.session.model, permissionMode: 'default' })
    await store.createSession(other)
    await engine.setFollowup('slot text')
    await press('first')
    await press('\r')
    await waitFor(paint, () => started)
    await press(`/resume ${which === 'the same' ? id : other.id}`)
    await press('\r')
    await waitFor(paint, () => resumed !== undefined && frame().includes('resumed '))
    release()
    await Bun.sleep(50)
    await paint()
    expect(await userTexts(store, id)).toEqual(['first'])
    expect((await store.loadSession(id)).session.followup).toBe('slot text')
    if (which === 'the same') {
      await press('second')
      await press('\r')
      await waitFor(paint, () => resumed?.engine.getFollowup() === null && resumed.engine.liveTurnId() === null)
      await Bun.sleep(20)
      expect(await userTexts(store, id)).toEqual(['first', 'second', 'slot text'])
    }
    await resumed?.engine.close()
  }, {
    stream,
    onRuntimeChanged(next) {
      // The resumed engine gets its own provider client.
      next.provider.stream = stream
      resumed = next
      return true
    },
  })
})

test('Esc between a turn and its follow-up cancels the follow-up', async () => {
  let requests = 0
  await withApp(async ({ engine, store, press, paint }) => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let parked = false
    const listPendingAsks = store.listPendingAsks.bind(store)
    store.listPendingAsks = async (sessionId) => {
      if (!parked && engine.liveTurnId() === null && engine.session.lastEnd !== undefined) {
        parked = true
        await gate
      }
      return listPendingAsks(sessionId)
    }
    await engine.setFollowup('slot text')
    await press('first')
    await press('\r')
    await waitFor(paint, () => parked)
    await press('\x1b')
    await waitFor(paint, () => true)
    await Bun.sleep(150)
    release()
    await Bun.sleep(50)
    await paint()
    expect(await userTexts(store, engine.session.id)).toEqual(['first'])
    expect(engine.getFollowup()).toBeNull()
    expect(requests).toBe(1)
  }, {
    async *stream() {
      requests++
      yield { type: 'text_delta', text: 'reply' }
      yield { type: 'stop', reason: 'end' }
    },
  })
})

test('mouse wheel scrolls the conversation by lines and preserves the composer draft', async () => {
  await withApp(async ({ frame, press }) => {
    await press('unfinished')
    expect(frame()).toContain('saved line 30')

    await press('\x1b[<64;5;4M prompt')
    expect(frame()).toContain('saved line 27')
    expect(frame()).not.toContain('saved line 28')
    expect(frame()).toContain('unfinished prompt')

    await press('\x1b[<64;5;')
    await press('4M\x1b[<64;5;4M')
    expect(frame()).toContain('saved line 21')
    expect(frame()).not.toContain('saved line 22')

    await press('\x1b[<65;5;15M\x1b[<0;5;4M\x1b[<0;5;4m')
    expect(frame()).not.toContain('saved line 22')
    expect(frame()).toContain('unfinished prompt')
    expect(frame()).not.toContain('[<')

    await press('\x1b[<65;5;4M'.repeat(3))
    expect(frame()).toContain('saved line 30')
    expect(frame()).not.toContain('Ctrl+L latest')
  })
})

test('wheel scrolling keeps earlier messages in view while a response streams', async () => {
  await withApp(async ({ engine, frame, press }) => {
    let continueResponse!: () => void
    const nextChunk = new Promise<void>((resolve) => { continueResponse = resolve })
    engine.submitMessage = async function* () {
      yield { type: 'text_delta', text: 'response started' }
      await nextChunk
      yield { type: 'text_delta', text: '\nresponse finished' }
      return { reason: 'completed' }
    }
    try {
      await press('start a response')
      await press('\r')
      for (let i = 0; i < 100 && !frame().includes('response started'); i++) await Bun.sleep(5)
      expect(frame()).toContain('response started')

      await press('\x1b[<64;5;4M'.repeat(3))
      const savedLines = frame().match(/saved line \d+/g)
      expect(savedLines?.length).toBeGreaterThan(0)
      expect(frame()).not.toContain('response started')

      continueResponse()
      for (let i = 0; i < 100 && frame().includes('Working…'); i++) await Bun.sleep(5)
      expect(frame()).not.toContain('Working…')
      expect(frame().match(/saved line \d+/g)?.[0]).toBe(savedLines?.[0])
      expect(frame()).not.toContain('response finished')

      await press('\x1b[<65;5;4M'.repeat(5))
      expect(frame()).toContain('response finished')
    } finally {
      continueResponse()
    }
  })
})

test('the queue editor holds a message across a turn boundary and saves it in place', async () => {
  await withApp(async ({ engine, frame, press }) => {
    let finishTurn!: () => void
    const activeTurn = new Promise<void>((resolve) => { finishTurn = resolve })
    const submitted: string[] = []
    engine.submitMessage = async function* (message) {
      const text = typeof message === 'string' ? message : message.text
      submitted.push(text)
      if (submitted.length === 1) await activeTurn
      return { reason: 'completed' }
    }
    const submit = async (text: string) => {
      await press(text)
      await press('\r')
    }
    try {
      await submit('active question')
      await submit('first queued message')
      await submit('second queued message')
      await submit('third queued message')
      await submit('/queue')
      expect(frame()).toContain('Edit with /queue edit <n>')

      await submit('/queue edit 1')
      expect(frame()).toContain('Editing queued message')
      await press(' discarded change')
      await press('\x1b')
      expect(frame()).not.toContain('Editing queued message')

      await submit('/queue edit 2')
      expect(frame()).toContain('second queued message')
      await press('\x0a')
      await press('added line')
      finishTurn()
      for (let i = 0; i < 100 && frame().includes('Working…'); i++) await Bun.sleep(5)
      expect(submitted).toEqual(['active question', 'first queued message'])
      expect(frame()).toContain('Editing queued message')

      await press('\r')
      for (let i = 0; i < 100 && submitted.length < 4; i++) await Bun.sleep(5)
      expect(submitted).toEqual([
        'active question', 'first queued message', 'second queued message\nadded line', 'third queued message',
      ])
    } finally {
      finishTurn()
    }
  })
})

test('/mode lets the user select and cancel a permission mode with the keyboard', async () => {
  await withApp(async ({ engine, frame, press }) => {
    await press('/mode')
    await press('\r')
    expect(frame()).toContain('Permission mode')
    expect(frame()).toContain('default (current)')
    for (const mode of ['acceptEdits', 'plan', 'dontAsk']) expect(frame()).toContain(mode)

    await press('\x1b[B')
    await press('\x1b[B')
    expect(engine.session.permissionMode).toBe('default')
    await press('\r')
    expect(engine.session.permissionMode).toBe('plan')
    expect(frame()).toContain('mode plan')
    expect(frame()).not.toContain('Permission mode')

    await press('/mode ')
    await press('\r')
    expect(frame()).toContain('plan (current)')
    await press('\x1b[A')
    await press('\x1b')
    expect(frame()).not.toContain('Permission mode')
    expect(engine.session.permissionMode).toBe('plan')

    await press('/mode')
    await press('\r')
    await press('\x1b[B')
    await press('\r')
    expect(engine.session.permissionMode).toBe('dontAsk')

    await press('/mode acceptEdits')
    await press('\r')
    expect(engine.session.permissionMode).toBe('acceptEdits')
    expect(frame()).toContain('mode acceptEdits')
  })
})

test('the permission dialog can open the mode picker', async () => {
  await withApp(async ({ engine, frame, press, paint, permit }) => {
    const controller = new AbortController()
    const approval = permit({
      type: 'permission_ask', id: 'call', tool: 'Bash', input: { command: 'echo hi' }, message: 'Run?',
    }, controller.signal).catch(() => undefined)
    try {
      await paint()
      expect(frame()).toContain('Allow Bash?')
      await press('/')
      expect(frame()).toContain('Permission mode')
      await press('\x1b[B')
      await press('\x1b[B')
      await press('\x1b[B')
      await press('\r')
      expect(engine.session.permissionMode).toBe('dontAsk')
    } finally {
      controller.abort()
      await approval
    }
  })
})

test('/theme selects and persists a theme, and Escape cancels the picker', async () => {
  await withApp(async ({ home, frame, press }) => {
    const path = join(home, 'config.yaml')
    writeFileSync(path, '# Keep this comment\nmodel: llama3.2\n')
    const submit = async (line: string) => {
      await press(line)
      await press('\r')
    }
    const configured = () => loadConfig({ home, flags: { provider: 'ollama' } }).syntaxTheme

    await submit('/theme')
    expect(frame()).toContain('Syntax highlighting theme')
    expect(frame()).toContain('dark (current)')
    await press('\x1b[B')
    await press('\x1b')
    expect(configured()).toBe('dark')

    await submit('/theme')
    await press('\x1b[B')
    await press('\r')
    expect(configured()).toBe('light')
    expect(readFileSync(path, 'utf8')).toContain('# Keep this comment\nmodel: llama3.2\n')

    await submit('/theme')
    expect(frame()).toContain('light (current)')
    await press('\x1b')
    await submit('/theme off')
    expect(configured()).toBe('off')
    await submit('/theme invalid')
    expect(configured()).toBe('off')
    expect(frame()).toContain('usage: /theme dark|light|off')
  })
})

test('diff shares a wide viewport and falls back to a full-width panel on resize', async () => {
  await withApp(async ({ home, frame, press, resize }) => {
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: home }).exitCode).toBe(0)
    writeFileSync(join(home, 'example.txt'), 'staged addition\n')
    expect(Bun.spawnSync(['git', 'add', 'example.txt'], { cwd: home }).exitCode).toBe(0)
    await press('/diff')
    await press('\r')
    for (let i = 0; i < 100 && !frame().includes('Changes'); i++) await Bun.sleep(5)
    expect(frame()).toContain('saved line 30')
    expect(frame()).toContain('Changes')
    expect(frame()).toContain('example.txt')

    await press('\x1b[5~')
    expect(frame()).not.toContain('saved line 30')
    expect(frame()).toContain('example.txt')
    await press('\x07')
    await press('\x1b[6~')
    expect(frame()).toContain('+staged addition')
    await resize(60)
    expect(frame()).toContain('Changes')
    expect(frame()).not.toContain('saved line')
    await press('\x1b')
    await press('\x0c')
    expect(frame()).toContain('saved line 30')
    expect(frame()).not.toContain('Changes')
  })
})

test('find highlights matches and jumps backward and forward without consuming the draft', async () => {
  await withApp(async ({ frame, press }) => {
    await press('unfinished prompt')
    await press('\x06')
    await press('saved line 1')
    expect(frame()).toContain('1/11 matches')
    expect(frame()).toContain('saved line 1\n')
    expect(frame()).not.toContain('saved line 30')
    await press('\x1b[B')
    expect(frame()).toContain('2/11 matches')
    expect(frame()).toContain('saved line 10')
    await press('\x1b[A')
    expect(frame()).toContain('1/11 matches')
    await press('\x1b')
    expect(frame()).toContain('unfinished prompt')
    expect(frame()).not.toContain('saved line 30')
  })
})

test('find retains separate matches within a row and finds literal text across a wrap', () => {
  const rows = [{ kind: 'assistant' as const, text: 'ab AB a.b c' }]
  expect(findTranscriptMatches(rows, 8, 'ab')).toEqual([
    { row: 0, line: 1, start: 0, endLine: 1, end: 2 },
    { row: 0, line: 1, start: 3, endLine: 1, end: 5 },
  ])
  expect(findTranscriptMatches(rows, 8, 'a.b')).toEqual([
    { row: 0, line: 1, start: 6, endLine: 2, end: 1 },
  ])
})

test('logs display Bash progress and background task status beside the conversation', async () => {
  await withApp(async ({ home, engine, frame, press }) => {
    let finish!: () => void
    const blocked = new Promise<void>((resolve) => { finish = resolve })
    engine.submitMessage = async function* () {
      yield { type: 'tool_call', name: 'Bash', id: 'bash_1', input: { command: 'run checks' } }
      yield { type: 'tool_progress', id: 'bash_1', text: 'checks are still running\n' }
      await blocked
      yield { type: 'tool_result', id: 'bash_1', result: { toolUseId: 'bash_1', ok: true, content: 'checks finished\nexit_code=0\ncwd=/tmp' } }
      return { reason: 'completed' }
    }
    try {
      await press('/logs')
      await press('\r')
      expect(frame()).toContain('Bash & tasks')
      await press('check the project')
      await press('\r')
      for (let i = 0; i < 100 && !frame().includes('checks are still running'); i++) await Bun.sleep(5)
      expect(frame()).toContain('saved line 30')
      expect(frame()).toContain('│ checks are still running')
      expect(frame()).toContain('running · run checks')

      const outputFile = join(home, 'background.log')
      writeFileSync(outputFile, 'background output\n')
      const task = engine.tasks.register({ command: 'watch project', outputFile, kill() {} })
      for (let i = 0; i < 120 && !frame().includes('background output'); i++) await Bun.sleep(5)
      expect(frame()).toContain('running · watch project')
      expect(frame()).toContain('background output')
      engine.tasks.complete(task.id, 2)
      for (let i = 0; i < 120 && !frame().includes('exit 2'); i++) await Bun.sleep(5)
      expect(frame()).toContain('exit 2')
      finish()
      await press('\x07')
      await press('\x1b[D')
      expect(frame()).toContain('exit 0 · run checks')
      expect(frame()).toContain('checks finished')
    } finally {
      finish()
    }
  })
})

test('terminal owns input only while focused, resizes and preserves the shell when hidden', async () => {
  const writes: string[] = []
  const dimensions: number[] = []
  let opened = 0
  let closed = 0
  await withApp(async ({ frame, press, resize, paint, permit }) => {
    await press('/terminal')
    await press('\r')
    expect(frame()).toContain('shell ready')
    expect(frame()).toContain('saved line 30')
    await press('command input')
    await press('\x1b[A')
    await press('\x03')
    expect(writes).toEqual(['command input', '\x1b[A', '\x03'])
    await press('\x1b[<64;5;4M')
    expect(frame()).not.toContain('saved line 30')
    await press('\x1b[<65;105;4M')
    expect(frame()).not.toContain('saved line 30')
    await press('\x1b[<65;5;4M')
    expect(frame()).toContain('saved line 30')
    expect(writes).toEqual(['command input', '\x1b[A', '\x03'])
    await resize(70)
    expect(dimensions.at(-1)).toBe(70)

    const answer = permit({ type: 'permission_ask', id: 'call', tool: 'Bash', input: { command: 'echo hi' }, message: 'Run?' }, new AbortController().signal)
    await paint()
    await press('n')
    expect(await answer).toBe('deny')
    expect(writes).not.toContain('n')

    await press('\x07')
    await press('/terminal')
    await press('\r')
    expect(frame()).not.toContain('shell ready')
    expect(closed).toBe(0)
    await press('/terminal')
    await press('\r')
    expect(frame()).toContain('shell ready')
    expect(opened).toBe(1)
    await press('\x07')
    await press('/terminal close')
    await press('\r')
    expect(closed).toBe(1)
    expect(frame()).not.toContain('shell ready')
  }, {
    openTerminal({ columns, onScreen }) {
      opened++
      dimensions.push(columns)
      onScreen({ lines: ['shell ready'] })
      return {
        write: (input) => { writes.push(input) },
        resize: (cols) => { dimensions.push(cols) },
        scroll() {},
        close() { closed++ },
      }
    },
  })
})
