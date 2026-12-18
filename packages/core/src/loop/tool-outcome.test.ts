import { expect, test } from 'bun:test'
import { classifyToolOutcome } from './tool-outcome'

const signal = new AbortController().signal

test('classifies Bash by exit status and ignores stdout and getters', () => {
  const output = { exitCode: 1, content: 'ok' }
  expect(classifyToolOutcome('Bash', {}, output, signal)).toMatchObject({
    ok: false, exitCode: 1, outcome: 'execution_error',
  })
  expect(classifyToolOutcome('Bash', {}, { exitCode: 0, content: 'Bash failed:' }, signal).ok).toBe(true)
  expect(classifyToolOutcome('Bash', {}, { get exitCode() { throw Error() } }, signal).exitCode).toBeUndefined()
  expect(classifyToolOutcome('Bash', {}, output, AbortSignal.abort()).outcome).toBe('cancelled')
})

test('legacy failures and structured errors are not successful mutations', () => {
  for (const name of ['Edit', 'Write', 'NotebookEdit', 'ApplyPatch', 'TodoWrite', 'Read']) {
    expect(classifyToolOutcome(name, { path: 'a' }, name + ' failed: error', signal))
      .toMatchObject({ ok: false, changedFiles: [] })
  }
  expect(classifyToolOutcome('Edit', { path: 'a' }, 'Updated a', signal).changedFiles).toEqual(['a'])
  expect(classifyToolOutcome('custom', {}, { ok: false }, signal).ok).toBe(false)
  expect(classifyToolOutcome('custom', {}, { isError: true }, signal).ok).toBe(false)
})

test('partial patch failure preserves the applied prefix', () => {
  const input = { operations: [{ path: 'a' }, { path: 'b' }] }
  const result = classifyToolOutcome('ApplyPatch', input, 'ApplyPatch failed: applied 1 operations before failure. missing', signal)
  expect(result).toMatchObject({ ok: false, changedFiles: ['a'] })
  expect(classifyToolOutcome('ApplyPatch', input, 'created', signal).changedFiles).toEqual(['a', 'b'])
})
