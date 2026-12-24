import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { render } from 'ink'
import { createMemoryStore, loadConfig, type StreamEvent } from '@ravenclaw/core'
import { App, replayPendingAsksTo } from './app'
import { createAskBridge, openEngine, providerFromConfig } from './engine'
import { appendPrompt } from './prompt-history'

describe('app module', () => {
  test('exports App', async () => {
    const mod = await import('./app')
    expect(typeof mod.App).toBe('function')
  })

  test('renders the ChatGPT plan status line and exits on Ctrl+C', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-ink-'))
    try {
      const config = loadConfig({ home, flags: { provider: 'ollama', bare: true } })
      const provider = await providerFromConfig(config)
      const store = createMemoryStore()
      const ask = createAskBridge()
      const base = { config, provider, store, ask, cwd: home, lockHolderId: 'ink-test', lockHolderName: 'tui' as const }
      const { engine } = await openEngine({ ...base, askUser: ask.ask, funding: 'chatgpt_plan', tools: [] })
      const input = new PassThrough()
      const rawModeReady = new Promise<void>((resolve) => input.once('raw-mode-ready', resolve))
      const resume = input.resume.bind(input)
      let reading = false
      const stdin = Object.assign(input, {
        isTTY: true,
        setRawMode(enabled: boolean) {
          if (enabled) input.emit('raw-mode-ready')
        },
        ref() {},
        unref() {},
        resume() {
          reading = true
          return resume()
        },
      }) as unknown as NodeJS.ReadStream
      const stdout = Object.assign(new PassThrough(), { columns: 120 }) as unknown as NodeJS.WriteStream
      let output = ''
      stdout.on('data', (chunk) => { output += chunk.toString() })
      const instance = render(createElement(App, { runtime: { ...base, engine } }), {
        stdin, stdout, debug: true, patchConsole: false,
      })
      const waitUntilExit = instance.waitUntilExit()
      try {
        expect(output).toContain('ChatGPT plan')
        const onInterrupt = rawModeReady.then(async () => {
          expect(reading).toBe(true)
          input.write('\u0003')
          await waitUntilExit
          return true
        })
        const exited = await Promise.race([onInterrupt, Bun.sleep(1000).then(() => false)])
        expect(exited).toBe(true)
      } finally {
        instance.unmount()
        await engine.close()
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('shows once that the project is not trusted', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-ink-trust-'))
    const cwd = join(home, 'project')
    mkdirSync(join(cwd, '.ravenclaw'), { recursive: true })
    writeFileSync(join(cwd, '.ravenclaw', 'permissions.json'), '[{"tool":"Bash","behavior":"allow"}]')
    try {
      const config = loadConfig({ home: join(home, 'config'), flags: { provider: 'ollama', bare: true } })
      const provider = await providerFromConfig(config)
      const ask = createAskBridge()
      const base = { config, provider, store: createMemoryStore(), ask, cwd, lockHolderId: 'ink-trust', lockHolderName: 'tui' as const }
      const { engine, status } = await openEngine({ ...base, askUser: ask.ask, tools: [] })
      const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} }) as unknown as NodeJS.ReadStream
      const stdout = Object.assign(new PassThrough(), { columns: 200, rows: 40 }) as unknown as NodeJS.WriteStream
      let frame = ''
      stdout.on('data', (chunk) => { frame = chunk.toString() })
      const instance = render(createElement(App, { runtime: { ...base, engine, ...(status !== undefined ? { status } : {}) } }), {
        stdin, stdout, debug: true, patchConsole: false,
      })
      try {
        await Bun.sleep(100)
        expect(frame.split('is not trusted')).toHaveLength(2)
        expect(frame).toContain('permissions.json')
      } finally {
        instance.unmount()
        await engine.close()
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('first-paint replay abort is caught and still applies permission_ask', async () => {
    const events: StreamEvent[] = []
    async function* replay() {
      yield {
        type: 'permission_ask' as const,
        id: 'call_1',
        tool: 'Bash',
        input: { command: 'ls' },
        message: 'Run ls?',
      }
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    }
    const message = await replayPendingAsksTo(() => replay(), (event) => {
      events.push(event)
    })
    expect(message).toBe('aborted')
    expect(events.some((event) => event.type === 'permission_ask' && event.id === 'call_1')).toBe(
      true,
    )
  })

  test('keeps conversation and permission details independently scrollable during a Bash request', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-ink-permission-'))
    try {
      const config = loadConfig({ home, flags: { provider: 'ollama', bare: true } })
      const provider = await providerFromConfig(config)
      const store = createMemoryStore()
      const ask = createAskBridge()
      const base = { config, provider, store, ask, cwd: home, lockHolderId: 'ink-permission', lockHolderName: 'tui' as const }
      const { engine } = await openEngine({ ...base, askUser: ask.ask, tools: [] })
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
      const screen = Object.assign(new PassThrough(), { columns: 60, rows: 18, isTTY: true })
      const stdout = screen as unknown as NodeJS.WriteStream
      let frame = ''
      stdout.on('data', (chunk) => { frame = chunk.toString() })
      const initialMessages = [{
        id: 'old-turn',
        role: 'assistant' as const,
        blocks: [{ type: 'text' as const, text: Array.from({ length: 30 }, (_, i) => `progress line ${i + 1}`).join('\n') }],
        createdAt: 0,
      }]
      const instance = render(createElement(App, { runtime: { ...base, engine }, initialMessages }), {
        stdin, stdout, debug: true, patchConsole: false,
      })
      const settleFrame = () => new Promise<void>((resolve) => setImmediate(resolve))
      const press = async (key: string) => {
        const consumed = new Promise<void>((resolve) => input.once('readable', resolve))
        input.write(key)
        await consumed
        await settleFrame()
      }
      const abort = new AbortController()
      try {
        await ready
        await press('unfinished draft')
        const answer = ask.ask({
          type: 'permission_ask', id: 'call_1', tool: 'Bash', childSessionId: 'sess_child',
          input: { command: "printf '%s\\n' 'first'\nprintf '%s\\n' 'second'\nprintf '%s\\n' 'final argument'" },
          message: 'Run this command?',
        }, abort.signal)
        void answer.catch(() => undefined)
        await settleFrame()
        expect(frame).toContain('progress line 30')
        expect(frame).toContain('Allow Bash?')
        expect(frame).toContain('child sess_child')
        expect(frame).toContain('Run this command?')
        expect(frame).not.toContain('final argument')
        expect(frame).not.toContain('unfinished draft')

        await press('\x1b[5~')
        expect(frame).not.toContain('progress line 30')
        expect(frame).toContain('Allow Bash?')
        expect(frame).toContain('child sess_child')
        await press('\x1b[B')
        expect(frame).toContain('final argument')
        await press('\x1b[6~')
        expect(frame).toContain('progress line 30')
        expect(frame).toContain('final argument')
        await press('\x1b[5~')
        await press('\x0c')
        expect(frame).toContain('progress line 30')
        expect(frame).toContain('final argument')

        screen.rows = 8
        screen.columns = 34
        screen.emit('resize')
        await settleFrame()
        expect(frame.split('\n')).toHaveLength(7)
        expect(frame).toContain('progress line 30')
        expect(frame).toContain('Allow Bash?')
        expect(frame).toContain('y/n/a/i')
        await press('y')
        expect(await answer).toBe('allow')
        expect(frame).not.toContain('Allow Bash?')
        expect(frame).toContain('unfinished draft')
      } finally {
        abort.abort()
        instance.unmount()
        await engine.close()
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('completes commands and submits an edited multiline draft after browsing history', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-ink-editor-'))
    try {
      appendPrompt('older prompt', home)
      appendPrompt('last prompt', home)
      const config = loadConfig({ home, flags: { provider: 'ollama', bare: true } })
      const provider = await providerFromConfig(config)
      const store = createMemoryStore()
      const ask = createAskBridge()
      const base = { config, provider, store, ask, cwd: home, lockHolderId: 'ink-editor', lockHolderName: 'tui' as const }
      const { engine } = await openEngine({ ...base, askUser: ask.ask, tools: [] })
      const sent: string[] = []
      engine.submitMessage = async function* (message) {
        sent.push(typeof message === 'string' ? message : message.text ?? '')
        yield { type: 'text_delta', text: 'Editor test ' }
        yield { type: 'text_delta', text: 'response' }
        return { reason: 'completed' }
      }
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
      const screen = Object.assign(new PassThrough(), { columns: 60, rows: 18, isTTY: true })
      const stdout = screen as unknown as NodeJS.WriteStream
      let output = ''
      let frame = ''
      stdout.on('data', (chunk) => { frame = chunk.toString(); output += frame })
      const initialMessages = [{
        id: 'old-turn',
        role: 'assistant' as const,
        blocks: [{ type: 'text' as const, text: Array.from({ length: 80 }, (_, i) => `saved line ${i + 1}`).join('\n') }],
        createdAt: 0,
      }]
      const instance = render(createElement(App, { runtime: { ...base, engine }, initialMessages }), {
        stdin, stdout, debug: true, patchConsole: false,
      })
      const press = async (key: string) => {
        const consumed = new Promise<void>((resolve) => input.once('readable', resolve))
        input.write(key)
        await consumed
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      try {
        await ready
        expect(frame).toContain('saved line 80')
        expect(frame.split('\n')).toHaveLength(17)
        await press('\x1b[5~')
        expect(frame).not.toContain('saved line 80')
        expect(frame).toContain('Ctrl+L latest')
        screen.rows = 12
        screen.emit('resize')
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(frame.split('\n')).toHaveLength(11)
        expect(frame).toContain('Ask Raven')
        await press('\x0c')
        expect(frame).toContain('saved line 80')

        await press('/he')
        expect(output).toContain('/help')
        await press('\t')
        await press('\r')
        expect(output).toContain('/resume [id]')
        expect(sent).toEqual([])

        await press('가👩‍💻나')
        await press('\x1b[D')
        await press('\x7f')
        await press('\x1b[A')
        await press('\x1b[B')
        await press('\x12')
        await press('older')
        expect(output).toContain('1/1  older prompt')
        await press('\x1b')
        await press('\x05')
        await press('\n')
        await press('second line')
        await press('\r')

        expect(sent).toEqual(['가나\nsecond line'])
        expect(output).toContain('Editor test response')
      } finally {
        instance.unmount()
        await engine.close()
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('a refused prompt returns to the composer, and /retry keeps the rewind notice', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-ink-rewind-'))
    try {
      const config = loadConfig({ home, flags: { provider: 'ollama', bare: true } })
      const provider = await providerFromConfig(config)
      const store = createMemoryStore()
      const ask = createAskBridge()
      const base = { config, provider, store, ask, cwd: home, lockHolderId: 'ink-rewind', lockHolderName: 'tui' as const }
      const { engine } = await openEngine({ ...base, askUser: ask.ask, tools: [] })
      const sent: string[] = []
      engine.submitMessage = async function* (message) {
        sent.push(typeof message === 'string' ? message : message.text ?? '')
        if (sent.length > 1) return { reason: 'completed' }
        yield { type: 'status', message: 'reset is stuck', level: 'warning' }
        return { reason: 'rewind_pending', error: 'reset is stuck' }
      }
      let mail = ['child done']
      store.peekAgentMail = async () => mail
      engine.rewindLast = async () => ({ ok: true, notice: 'commits saved as refs/x', droppedText: 'old' })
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
      const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 24, isTTY: true }) as unknown as NodeJS.WriteStream
      let frame = ''
      stdout.on('data', (chunk) => { frame = chunk.toString() })
      const instance = render(createElement(App, { runtime: { ...base, engine } }), {
        stdin, stdout, debug: true, patchConsole: false,
      })
      const press = async (key: string) => {
        const consumed = new Promise<void>((resolve) => input.once('readable', resolve))
        input.write(key)
        await consumed
        await Bun.sleep(20)
      }
      try {
        await ready
        await press('fix it')
        await press('\r')
        expect(sent).toEqual(['fix it'])
        expect(frame).toContain('reset is stuck')
        mail = []
        await press('\r')
        expect(sent).toEqual(['fix it', 'fix it'])

        await press('/retry new text')
        await press('\r')
        expect(sent.at(-1)).toBe('new text')
        expect(frame).toContain('commits saved as refs/x')
      } finally {
        instance.unmount()
        await engine.close()
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
