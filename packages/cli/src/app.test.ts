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

  test('renders the ChatGPT plan status line on first paint', async () => {
    const home = mkdtempSync(join(tmpdir(), 'raven-ink-'))
    try {
      const config = loadConfig({ home, flags: { provider: 'ollama', bare: true } })
      const provider = await providerFromConfig(config)
      const store = createMemoryStore()
      const ask = createAskBridge()
      const base = { config, provider, store, ask, cwd: home, lockHolderId: 'ink-test', lockHolderName: 'tui' as const }
      const { engine } = await openEngine({ ...base, askUser: ask.ask, funding: 'chatgpt_plan', tools: [] })
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode() {},
        ref() {},
        unref() {},
      }) as unknown as NodeJS.ReadStream
      const stdout = Object.assign(new PassThrough(), { columns: 120 }) as unknown as NodeJS.WriteStream
      let output = ''
      stdout.on('data', (chunk) => { output += chunk.toString() })
      const instance = render(createElement(App, { runtime: { ...base, engine } }), {
        stdin, stdout, debug: true, patchConsole: false,
      })
      try {
        expect(output).toContain('ChatGPT plan')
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
