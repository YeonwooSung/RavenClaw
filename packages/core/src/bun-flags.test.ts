import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const repo = join(import.meta.dir, '../../..')

test('every program that starts Bun again keeps it from reading the files of the current directory', () => {
  const uses: string[] = []
  for (const pattern of ['packages/*/src/**/*.{ts,tsx}', 'scripts/**/*.ts']) {
    for (const path of new Bun.Glob(pattern).scanSync(repo)) {
      if (/\.test\.tsx?$|test-helper|\/skills\/builtin\//.test(path)) continue
      for (const { 0: use } of readFileSync(join(repo, path), 'utf8').matchAll(/(process\.execPath|process\.argv0|process\.argv\[0\]|\[\s*'bun')[^\n]*/g)) {
        uses.push(use)
        expect({ path, use }).toEqual({ path, use: expect.stringContaining('...BUN_ISOLATION_FLAGS') as unknown as string })
      }
    }
  }
  expect(uses.length).toBeGreaterThanOrEqual(3)
})
