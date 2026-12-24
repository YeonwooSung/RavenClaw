import { expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getModelProfile, type Provider } from '../packages/core/src'
import { fixture, grade, run, tasks } from './benchmark'

// Each case starts processes, which is slow while other suites run.
setDefaultTimeout(60_000)

test('100 distinct case ids, reject baseline and accept reference per group', () => {
  expect(new Set(tasks().map((t) => t.id)).size).toBe(100)
  for (const task of tasks().filter((t) => t.id.endsWith('-1'))) {
    const { cwd, cleanup } = fixture(task)
    try {
      expect(grade(task, cwd)).toBe(false)
      task.targets.forEach((p, i) => writeFileSync(join(cwd, p), task.reference[i]!))
      expect(grade(task, cwd)).toBe(true)
      writeFileSync(join(cwd, 'extra.js'), '')
      expect(grade(task, cwd)).toBe(false)
    } finally {
      cleanup()
    }
  }
})

for (const group of ['resume', 'context', 'recovery'])
  test(group + ' drives SDK without external model', async () => {
    const task = tasks().find((t) => t.id === group + '-1')!
    let call = 0
    const provider: Provider = {
      id: 'mock',
      apiMode: 'openai_compat',
      profile: getModelProfile,
      async *stream(req) {
        const index = call++
        if (
          JSON.stringify(req.messages.at(-1)).includes('deferred score requirement') ||
          JSON.stringify(req.messages.at(-1)).includes('Integration test failed')
        ) {
          yield { type: 'tool_call', id: 'read', name: 'Read', input: { path: 'score.js' } }
        } else if (
          req.messages.at(-1)?.role === 'tool' &&
          req.messages.at(-1)?.id &&
          index > 0 &&
          !JSON.stringify(req.messages).includes('"name":"Edit"')
        ) {
          yield {
            type: 'tool_call',
            id: 'edit',
            name: 'Edit',
            input: {
              path: 'score.js',
              old_string: task.files['score.js'],
              new_string: task.reference[0],
            },
          }
        } else yield { type: 'text_delta', text: task.request }
        yield { type: 'usage', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
        yield { type: 'stop', reason: 'stop' }
      },
    }
    const result = await run(task, 'gpt-5', provider)
    expect(result.usage.input).toBeGreaterThanOrEqual(4)
    expect(result.passed).toBe(true)
  })
