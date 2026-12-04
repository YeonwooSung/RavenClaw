import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { render } from 'ink'
import { createMemoryStore, loadConfig, type StreamEvent } from '@ravenclaw/core'
import { App, replayPendingAsksTo } from './app'
import { createAskBridge, openEngine, providerFromConfig } from './engine'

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
})
