import { expect, test } from 'bun:test'
import { Verification } from './verification'
import { classifyToolOutcome } from './tool-outcome'

function tracker() {
  const verification = new Verification()
  const signal = new AbortController().signal
  function tool(name: string, input: unknown, output: unknown) {
    verification.record(name, input, classifyToolOutcome(name, input, output, signal))
  }
  return {
    verification,
    edit: (output = 'Updated f') => tool('Edit', { path: 'f' }, output),
    bash: (command: string, exitCode = 0, run_in_background = false) =>
      tool('Bash', { command, run_in_background }, { exitCode }),
  }
}

test('a passed check covers only changes made before it', () => {
  const { edit, bash, verification } = tracker()
  edit('Edit failed: not unique')
  expect(verification.reason()).toBe('completed')
  edit()
  bash('bun run test')
  expect(verification.reason()).toBe('completed')
  edit()
  bash('echo test')
  bash('bun run test', 0, true)
  expect(verification.reason()).toBe('completed_unverified')
  bash('bun run test')
  expect(verification.reason()).toBe('completed')
})

test('an unrelated successful check cannot clear a failure', () => {
  const { edit, bash, verification } = tracker()
  bash('pytest', 1)
  edit()
  bash('ruff check .')
  expect(verification.reason()).toBe('verification_failed')
  expect(verification.nextHint()).toContain('failed')
  expect(verification.nextHint()).toContain('failed')
  expect(verification.nextHint()).toBeUndefined()
  bash('pytest')
  expect(verification.reason()).toBe('completed')
})

test('shell writes invalidate checks even on a partial failure', () => {
  const { bash, verification } = tracker()
  for (const command of ['echo hi > f', 'sed -i s/a/b/ f', 'touch new', 'git apply changes', 'cat f | tee f2']) {
    bash(command, 1)
    expect(verification.reason()).toBe('completed_unverified')
    bash('go test ./...')
    expect(verification.reason()).toBe('completed')
  }
})
