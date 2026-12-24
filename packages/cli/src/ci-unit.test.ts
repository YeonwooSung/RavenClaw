import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scriptPath = join(import.meta.dir, '../../..', 'scripts/ci-unit.sh')

describe('ci-unit.sh', () => {
  const text = readFileSync(scriptPath, 'utf8')
  const lines = text.split('\n')

  test('is a fail-closed targeted suite, not bare bun test', () => {
    expect(lines[0]).toBe('#!/usr/bin/env bash')
    expect(text).toMatch(/Docker hang/)
    expect(text).toContain('set -euo pipefail')
    expect(text).toContain('cd "$(dirname "$0")/.."')
    expect(lines.some((line) => /^\s*bun test\s*$/.test(line))).toBe(false)
  })

  const groups = [
    'packages/core',
    'packages/cli',
    'packages/providers',
    'packages/ads',
    'packages/sdk',
    'packages/acp',
    'packages/tui-opentui',
    'packages/durable',
    'scripts/benchmark.test.ts',
  ]

  /** Runs the script with a `bun` that only prints its arguments and fails for the named groups. */
  function runScript(failing: string[]) {
    const bin = mkdtempSync(join(tmpdir(), 'ravenclaw-ci-unit-'))
    try {
      const cases = failing.map((group) => `[ "$2" = '${group}' ] && exit 1\n`).join('')
      writeFileSync(join(bin, 'bun'), `#!/bin/sh\necho "bun $*"\n${cases}exit 0\n`)
      chmodSync(join(bin, 'bun'), 0o755)
      const ran = spawnSync('/bin/bash', [scriptPath], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` },
      })
      return { status: ran.status, stderr: ran.stderr, commands: ran.stdout.trim().split('\n') }
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  }

  test('runs every workspace package after core then cli', () => {
    const ran = runScript([])
    expect(ran.commands).toEqual(groups.map((group) => `bun test ${group}`))
    expect(ran.status).toBe(0)
  })

  test('runs the later groups after a failure, names the failed ones and fails', () => {
    const ran = runScript(['packages/core', 'packages/sdk'])
    expect(ran.commands).toEqual(groups.map((group) => `bun test ${group}`))
    expect(ran.stderr).toContain('Failed test groups: packages/core packages/sdk')
    expect(ran.status).toBe(1)
  })

  test('no-key CLI asserts doctor exits 1 instead of swallowing it', () => {
    const yml = readFileSync(
      join(import.meta.dir, '../../..', '.github/workflows/ci.yml'),
      'utf8',
    )
    expect(yml).not.toMatch(/doctor \|\| true/)
    expect(yml).toContain('bun packages/cli/src/index.ts doctor')
    expect(yml).toContain('test "$code" -eq 1')
  })

  test.each([
    ['0.1.34', true], ['0.2.0', true], ['0.1.33', false], ['0.0.99', false], ['', false],
  ])('the raven-exec action with raven "%s" checks the version, trusts the project and keeps its home outside the checkout', (version, works) => {
    const yml = readFileSync(join(import.meta.dir, '../../..', '.github/actions/raven-exec/action.yml'), 'utf8')
    expect(yml).toContain('RAVENCLAW_HOME: ${{ runner.temp }}/ravenclaw-home')
    const step = yml.slice(yml.indexOf('- name: Require permissions.json and run raven exec'))
    const script = step.slice(step.indexOf('run: |\n') + 'run: |\n'.length).replace(/^ {8}/gm, '')
    const root = mkdtempSync(join(tmpdir(), 'ravenclaw-action-'))
    try {
      mkdirSync(join(root, 'work', '.ravenclaw'), { recursive: true })
      writeFileSync(join(root, 'work', '.ravenclaw', 'permissions.json'), '[]')
      writeFileSync(join(root, 'raven'), `#!/bin/sh\nif [ "$1" = --version ]; then echo "${version}"; else echo "raven $*"; fi\n`)
      chmodSync(join(root, 'raven'), 0o755)
      const ran = spawnSync('/bin/bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          PATH: `${root}:/usr/bin:/bin`,
          RAVEN_PROMPT: 'go',
          RAVEN_WORKDIR: join(root, 'work'),
          RAVENCLAW_HOME: join(root, 'home'),
          RUNNER_TEMP: root,
        },
      })
      expect(ran.stderr).toBe('')
      if (!works) {
        expect(ran.stdout).toBe(`::error::raven-exec needs raven 0.1.34 or later, found ${version || 'no version'}. Set the input raven-version.\n`)
        expect(ran.status).toBe(1)
        return
      }
      expect(ran.stdout).toMatch(/^raven exec --json --dont-ask --tools-preset ci --trust-project --cwd \S+ go\n$/)
      expect(ran.status).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('CONTRIBUTING names ci-unit.sh for every workspace package', () => {
    const contributing = readFileSync(
      join(import.meta.dir, '../../..', 'CONTRIBUTING.md'),
      'utf8',
    )
    expect(contributing).toContain('scripts/ci-unit.sh')
    expect(contributing).toContain('packages/providers')
    expect(contributing).toContain('packages/ads')
    expect(contributing).toContain('packages/sdk')
    expect(contributing).toContain('packages/acp')
    expect(contributing).toContain('packages/tui-opentui')
    expect(contributing).toContain('packages/durable')
  })
})
