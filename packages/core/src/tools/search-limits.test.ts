import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import type { ToolContext, Turn } from '../types'
import { createGlobTool } from './glob'
import { createGrepTool } from './grep'
import { compileFileFilter } from './sandbox-search'
import { createDockerTerminalBackend, type TerminalBackend } from './terminal-backend'

const tempDirs: string[] = []
const originalPath = process.env.PATH

afterEach(() => {
  process.env.PATH = originalPath
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ravenclaw-limits-'))
  tempDirs.push(dir)
  return dir
}

function put(root: string, rel: string, text = 'x\n'): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), text)
}

/** `count` files under aaa/, which sorts before every other fixture directory. */
function crowd(root: string, count: number, text = 'filler\n'): void {
  for (let i = 0; i < count; i++) put(root, `aaa/f${String(i).padStart(4, '0')}.txt`, text)
}

function makeCtx(cwd: string, abort = new AbortController()): ToolContext {
  const turn: Turn = {
    id: 'turn_1',
    sessionId: 'sess_1',
    messages: [],
    round: 1,
    maxRounds: 80,
    graceUsed: false,
    abort,
    permissionMode: 'default',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compactGeneration: 0,
    funding: 'byok',
    cwd,
    model: 'dummy',
    readFiles: new Set(),
  }
  return { turn, signal: abort.signal, onProgress() {} }
}

/** Keep any real rg out of reach. */
function noRipgrep(): void {
  process.env.PATH = tempDir()
}

/** Put a shell script named rg first on PATH. `body` handles the search, not --version. */
function fakeRipgrep(body: string): void {
  const bin = tempDir()
  writeFileSync(
    join(bin, 'rg'),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'ripgrep 0.0.0'; exit 0; fi\n${body}\n`,
  )
  chmodSync(join(bin, 'rg'), 0o755)
  process.env.PATH = `${bin}:/usr/bin:/bin`
}

/** A docker backend that runs the generated script with the local shell. */
function scriptDocker(): TerminalBackend {
  return createDockerTerminalBackend({
    image: 'bash:5',
    runCommand: async (req) => {
      const script = req.args.at(-1) ?? ''
      const ran = spawnSync('/bin/bash', ['-c', script], {
        encoding: 'utf8',
        cwd: req.cwd,
        maxBuffer: 16 * 1024 * 1024,
        env: { PATH: process.env.PATH },
      })
      return { stdout: ran.stdout, stderr: ran.stderr, exitCode: ran.status ?? 1 }
    },
  })
}

function cannedDocker(stdout: string, exitCode = 0, stderr = ''): TerminalBackend {
  return createDockerTerminalBackend({
    image: 'bash:5',
    runCommand: async () => ({ stdout, stderr, exitCode }),
  })
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const lines = (out: string) => out.split('\n').filter((l) => l && !l.startsWith('['))

describe('Glob limits', () => {
  test('finds a file that sorts after more than 200 others', async () => {
    const root = tempDir()
    crowd(root, 260)
    put(root, 'zzz/tools/terminal-backend.ts')
    const out = await createGlobTool().execute({ pattern: '**/terminal-backend.ts' }, makeCtx(root))
    expect(out).toBe('zzz/tools/terminal-backend.ts')
  })

  test('caps matches at 200 and says how to narrow', async () => {
    const root = tempDir()
    crowd(root, 260)
    const out = await createGlobTool().execute({ pattern: '**/*.txt' }, makeCtx(root))
    expect(lines(out)).toHaveLength(200)
    expect(out).toMatch(/first 200 matching files/)
    expect(out).toMatch(/narrow/i)
  })

  test('exactly 200 matches carries no notice', async () => {
    const root = tempDir()
    crowd(root, 200)
    const out = await createGlobTool().execute({ pattern: '**/*.txt' }, makeCtx(root))
    expect(out.split('\n')).toHaveLength(200)
    expect(out).not.toContain('[')
  })

  test('says so when the visited-file limit stops the walk', async () => {
    const root = tempDir()
    crowd(root, 30)
    put(root, 'zzz/late.ts')
    const tool = createGlobTool(undefined, { maxVisited: 20 })
    const out = await tool.execute({ pattern: '**/late.ts' }, makeCtx(root))
    expect(out).toMatch(/^No files matched in the searched part\./)
    expect(out).toMatch(/after visiting 20 files/)
  })

  test('says so when the depth limit skips directories', async () => {
    const root = tempDir()
    put(root, `${'d/'.repeat(22)}deep.ts`)
    const out = await createGlobTool().execute({ pattern: '**/*.ts' }, makeCtx(root))
    expect(out).toMatch(/^No files matched in the searched part\./)
    expect(out).toMatch(/deeper than 20 levels/)
  })

  test('explicit text for no match and for a missing path', async () => {
    const root = tempDir()
    put(root, 'a.ts')
    const tool = createGlobTool()
    expect(await tool.execute({ pattern: '*.rs' }, makeCtx(root))).toBe('No files matched.')
    expect(await tool.execute({ pattern: '*', path: 'nope' }, makeCtx(root))).toBe(
      'Glob failed: path does not exist: nope',
    )
  })

  test('notices an abort that arrives during the walk', async () => {
    const root = tempDir()
    crowd(root, 1500)
    const abort = new AbortController()
    const pending = createGlobTool().execute({ pattern: '**/none' }, makeCtx(root, abort))
    setImmediate(() => abort.abort())
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('Grep limits without ripgrep', () => {
  test('searches past the first 200 files', async () => {
    noRipgrep()
    const root = tempDir()
    crowd(root, 260)
    put(root, 'zzz/hit.ts', 'LATE_TOKEN\n')
    const out = await createGrepTool().execute({ pattern: 'LATE_TOKEN' }, makeCtx(root))
    expect(out).toBe('zzz/hit.ts:1:LATE_TOKEN')
  })

  test('limits files with hits and says how to narrow', async () => {
    noRipgrep()
    const root = tempDir()
    crowd(root, 230, 'T\n')
    const out = await createGrepTool().execute({ pattern: 'T' }, makeCtx(root))
    expect(lines(out)).toHaveLength(200)
    expect(out).toMatch(/first 200 files with matches/)
    expect(out).toMatch(/narrow/i)
  })

  test('says so when the read budget stops the search', async () => {
    noRipgrep()
    const root = tempDir()
    put(root, 'a.txt', 'y'.repeat(11 * 1024 * 1024))
    put(root, 'b.txt', 'LATE_TOKEN\n')
    const out = await createGrepTool().execute({ pattern: 'LATE_TOKEN' }, makeCtx(root))
    expect(out).toMatch(/^No matches in the searched part\./)
    expect(out).toMatch(/after reading 10 MB/)
  })

  test('explicit text for no match and for a missing path', async () => {
    noRipgrep()
    const root = tempDir()
    put(root, 'a.ts')
    const tool = createGrepTool()
    expect(await tool.execute({ pattern: 'zzz' }, makeCtx(root))).toBe('No matches.')
    expect(await tool.execute({ pattern: 'x', path: 'nope' }, makeCtx(root))).toBe(
      'Grep failed: path does not exist: nope',
    )
  })

  test('keeps the notice when the output is also over the character cap', async () => {
    noRipgrep()
    const root = tempDir()
    crowd(root, 230, `T ${'p'.repeat(150)}\n`)
    const out = await createGrepTool().execute({ pattern: 'T' }, makeCtx(root))
    expect(out.length).toBeLessThanOrEqual(20_000)
    expect(out).toMatch(/exceeds 20000 characters/)
    expect(out).toMatch(/first 200 files with matches/)
  })
})

describe('Grep limits with ripgrep', () => {
  test('output over the buffer returns partial matches with a notice', async () => {
    const root = tempDir()
    put(root, 'walker-only.ts', 'TOKEN\n')
    fakeRipgrep(
      `awk 'BEGIN { s = sprintf("%1000s", ""); for (i = 1; i <= 3000; i++) print "from-rg.ts:" i ":" s }'`,
    )
    const out = await createGrepTool().execute({ pattern: 'TOKEN' }, makeCtx(root))
    expect(out).toContain('from-rg.ts:1:')
    expect(out).not.toContain('walker-only.ts')
    expect(out).toMatch(/more than 2 MB/)
  })

  test('a timeout returns partial matches with a notice', async () => {
    const root = tempDir()
    put(root, 'walker-only.ts', 'TOKEN\n')
    fakeRipgrep(`echo 'from-rg.ts:1:TOKEN'\nexec sleep 20`)
    const tool = createGrepTool(undefined, { rgTimeoutMs: 500 })
    const started = Date.now()
    const out = await tool.execute({ pattern: 'TOKEN' }, makeCtx(root))
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(out).toContain('from-rg.ts:1:TOKEN')
    expect(out).not.toContain('walker-only.ts')
    expect(out).toMatch(/timed out/)
  })

  test('a timeout with no output is a failure', async () => {
    const root = tempDir()
    fakeRipgrep('exec sleep 20')
    const tool = createGrepTool(undefined, { rgTimeoutMs: 200 })
    expect(await tool.execute({ pattern: 'x' }, makeCtx(root))).toMatch(/^Grep failed: .*timed out/)
  })

  test('an rg on a relative PATH entry runs from any search root', async () => {
    const cwd = tempDir()
    writeFileSync(join(cwd, 'a.ts'), 'needle\n')
    fakeRipgrep("echo './a.ts:1:from fake rg'")
    const bin = process.env.PATH!.split(':')[0]!
    process.env.PATH = `${relative(process.cwd(), bin)}:/usr/bin:/bin`
    expect(await createGrepTool().execute({ pattern: 'needle' }, makeCtx(cwd))).toBe('a.ts:1:from fake rg')
  })

  test('abort kills a running rg', async () => {
    const root = tempDir()
    const pidFile = join(tempDir(), 'pid')
    fakeRipgrep(`echo $$ > '${pidFile}'\nexec sleep 20`)
    const abort = new AbortController()
    const pending = createGrepTool().execute({ pattern: 'x' }, makeCtx(root, abort))
    while (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim() === '') await Bun.sleep(10)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    expect(isRunning(pid)).toBe(true)
    abort.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    for (let i = 0; i < 100 && isRunning(pid); i++) await Bun.sleep(20)
    expect(isRunning(pid)).toBe(false)
  })

  test('no match and the files-with-matches limit', async () => {
    const root = tempDir()
    fakeRipgrep('exit 1')
    expect(await createGrepTool().execute({ pattern: 'x' }, makeCtx(root))).toBe('No matches.')
    fakeRipgrep(`awk 'BEGIN { for (i = 1; i <= 230; i++) print "f" i ".ts:1:x" }'`)
    const out = await createGrepTool().execute({ pattern: 'x' }, makeCtx(root))
    expect(lines(out)).toHaveLength(200)
    expect(out).toMatch(/first 200 files with matches/)
  })
})

describe('docker search limits', () => {
  test('glob applies the 200 limit to matches, not visited files', async () => {
    const root = tempDir()
    crowd(root, 260)
    put(root, 'zzz/tools/terminal-backend.ts')
    const tool = createGlobTool(scriptDocker())
    expect(await tool.execute({ pattern: '**/terminal-backend.ts' }, makeCtx(root))).toBe(
      'zzz/tools/terminal-backend.ts',
    )
    const all = await tool.execute({ pattern: '**/*.txt' }, makeCtx(root))
    expect(lines(all)).toHaveLength(200)
    expect(all).toMatch(/first 200 matching files/)
  })

  test('glob reports visit and depth limits, no match and a missing path', async () => {
    const root = tempDir()
    crowd(root, 30)
    put(root, `zzz/${'d/'.repeat(21)}deep.ts`)
    const capped = await createGlobTool(scriptDocker(), { maxVisited: 20 }).execute(
      { pattern: '**/*.rs' },
      makeCtx(root),
    )
    expect(capped).toMatch(/after visiting 20 files/)
    const tool = createGlobTool(scriptDocker())
    const deep = await tool.execute({ pattern: '**/*.ts' }, makeCtx(root))
    expect(deep).toMatch(/^No files matched in the searched part\./)
    expect(deep).toMatch(/deeper than 20 levels/)
    expect(await tool.execute({ pattern: '*', path: 'nope' }, makeCtx(root))).toBe(
      'Glob failed: path does not exist: nope',
    )
  })

  test('glob does not report depth for directories that are ignored or within the limit', async () => {
    const root = tempDir()
    put(root, `node_modules/${'d/'.repeat(24)}deep.ts`)
    put(root, `${'e/'.repeat(20)}edge.ts`)
    const out = await createGlobTool(scriptDocker()).execute({ pattern: '**/*.ts' }, makeCtx(root))
    expect(out).toBe(`${'e/'.repeat(20)}edge.ts`)
    expect(await createGlobTool().execute({ pattern: '**/*.ts' }, makeCtx(root))).toBe(out)
  })

  test('glob searches an explicit directory with an ignored name, or a single file', async () => {
    const root = tempDir()
    put(root, 'build/out.js')
    put(root, 'src/vendor')
    const tool = createGlobTool(scriptDocker())
    expect(await tool.execute({ pattern: '*.js', path: 'build' }, makeCtx(root))).toBe('build/out.js')
    expect(await tool.execute({ pattern: 'vendor', path: 'src/vendor' }, makeCtx(root))).toBe(
      'src/vendor',
    )
    expect(await tool.execute({ pattern: '**/vendor' }, makeCtx(root))).toBe('src/vendor')
  })

  test('grep without rg in the container searches past 200 files and caps files with hits', async () => {
    noRipgrep()
    process.env.PATH = `${process.env.PATH}:/usr/bin:/bin`
    const root = tempDir()
    crowd(root, 260)
    put(root, 'zzz/it\'s a hit.ts', 'LATE_TOKEN\n')
    const tool = createGrepTool(scriptDocker())
    expect(await tool.execute({ pattern: 'LATE_TOKEN' }, makeCtx(root))).toBe(
      "zzz/it's a hit.ts:1:LATE_TOKEN",
    )
    expect(await tool.execute({ pattern: 'ABSENT' }, makeCtx(root))).toBe('No matches.')
    const many = await tool.execute({ pattern: 'filler' }, makeCtx(root))
    expect(lines(many)).toHaveLength(200)
    expect(many).toMatch(/first 200 files with matches/)
    const capped = await createGrepTool(scriptDocker(), { maxVisited: 20 }).execute(
      { pattern: 'ABSENT' },
      makeCtx(root),
    )
    // The order of files differs between file systems, so the pattern is one that no file has.
    expect(capped).toMatch(/^No matches in the searched part\./)
    expect(capped).toMatch(/after visiting 20 files/)
    expect(await tool.execute({ pattern: '(' }, makeCtx(root))).toMatch(/^Grep failed:/)
  })

  test('grep output over the buffer is cut with a notice', async () => {
    const root = tempDir()
    fakeRipgrep(
      `awk 'BEGIN { s = sprintf("%1000s", ""); for (i = 1; i <= 3000; i++) print "from-rg.ts:" i ":" s }'`,
    )
    const out = await createGrepTool(scriptDocker()).execute({ pattern: 'x' }, makeCtx(root))
    expect(out).toContain('from-rg.ts:1:')
    expect(out).toMatch(/more than 2 MB/)
  })

  test('a timeout returns partial results with a notice', async () => {
    const root = tempDir()
    const grep = await createGrepTool(cannedDocker(`a.ts:1:x\nb.ts:2:par`, 124)).execute(
      { pattern: 'x' },
      makeCtx(root),
    )
    expect(grep).toContain('a.ts:1:x')
    expect(grep).not.toContain('b.ts')
    expect(grep).toMatch(/timed out/)
    const glob = await createGlobTool(cannedDocker(`${root}/a.ts\n${root}/par`, 124)).execute(
      { pattern: '**' },
      makeCtx(root),
    )
    expect(glob.split('\n')[0]).toBe('a.ts')
    expect(glob).toMatch(/timed out/)
  })
})

describe('docker glob listings', () => {
  test('matches after more than 2 MB of visited paths', async () => {
    const root = tempDir()
    const long = ['a', 'b', 'c'].map((c) => c.repeat(200)).join('/')
    mkdirSync(join(root, long), { recursive: true })
    for (let i = 0; i < 3600; i++) writeFileSync(join(root, long, `f${i}.txt`), '')
    put(root, 'zzz/wanted.ts')
    const tool = createGlobTool(scriptDocker())
    expect(await tool.execute({ pattern: '**/wanted.ts' }, makeCtx(root))).toBe('zzz/wanted.ts')
  }, 20_000)
})

describe('a match on a line that cannot be shown whole', () => {
  const longLine = `awk 'BEGIN { s = "x"; while (length(s) < 3000000) s = s s; print "min.js:1:" s }'`

  test('local rg output over the buffer keeps the file and line', async () => {
    const root = tempDir()
    fakeRipgrep(longLine)
    const out = await createGrepTool().execute({ pattern: 'x' }, makeCtx(root))
    expect(out).toMatch(/^min\.js:1:x+ \[line cut\]\n/)
    expect(out).toMatch(/more than 2 MB/)
    expect(out.length).toBeLessThan(2_000)
  })

  test('local rg timeout in the middle of the first line', async () => {
    const root = tempDir()
    fakeRipgrep(`printf 'a.ts:7:partial'\nexec sleep 20`)
    const tool = createGrepTool(undefined, { rgTimeoutMs: 500 })
    const out = await tool.execute({ pattern: 'partial' }, makeCtx(root))
    expect(out).toMatch(/^a\.ts:7:partial \[line cut\]\n/)
    expect(out).toMatch(/timed out/)
  })

  test('docker grep over the buffer and on timeout', async () => {
    noRipgrep()
    process.env.PATH = `${process.env.PATH}:/usr/bin:/bin`
    const root = tempDir()
    put(root, 'min.js', `TOKEN${'x'.repeat(3 * 1024 * 1024)}\n`)
    const out = await createGrepTool(scriptDocker()).execute({ pattern: 'TOKEN' }, makeCtx(root))
    expect(out).toMatch(/^min\.js:1:TOKENx+ \[line cut\]\n/)
    const timedOut = await createGrepTool(cannedDocker('a.ts:7:partial', 124)).execute(
      { pattern: 'partial' },
      makeCtx(root),
    )
    expect(timedOut).toMatch(/^a\.ts:7:partial \[line cut\]\n/)
  })
})

const FILTER_TREE = [
  'top.ts',
  'top.js',
  'src/a.ts',
  'src/a.test.ts',
  'src/deep/b.tsx',
  'other/src/c.ts',
]

const FILTER_CASES: Array<[string, string[]]> = [
  ['*.ts', ['other/src/c.ts', 'src/a.test.ts', 'src/a.ts', 'top.ts']],
  ['src/*.ts', ['src/a.test.ts', 'src/a.ts']],
  ['**/*.ts', ['other/src/c.ts', 'src/a.test.ts', 'src/a.ts', 'top.ts']],
  ['*.{js,tsx}', ['src/deep/b.tsx', 'top.js']],
  ['/top.[jt]s', ['top.js', 'top.ts']],
  ['!*.ts', ['src/deep/b.tsx', 'top.js']],
  ['!src', ['top.js', 'top.ts']],
  ['{src/**,test/**}', ['src/a.test.ts', 'src/a.ts', 'src/deep/b.tsx']],
  ['{**/*.ts,**/*.tsx}', ['other/src/c.ts', 'src/a.test.ts', 'src/a.ts', 'src/deep/b.tsx', 'top.ts']],
  ['src/{**/*.ts,*.md}', ['src/a.test.ts', 'src/a.ts']],
  ['src/{deep/**,a.ts}', ['src/a.ts', 'src/deep/b.tsx']],
  ['{other/**/c.ts,top.js}', ['other/src/c.ts', 'top.js']],
  ['**', FILTER_TREE.toSorted()],
  // ripgrep drops a stray "}" and empty alternatives, and has no escapes inside a class.
  ['top}.ts', ['top.ts']],
  ['top{,x}.ts', []],
  ['top.[!j]s', ['top.ts']],
  ['top[].]ts', ['top.ts']],
  ['top[[:.]ts', ['top.ts']],
  // ripgrep 15 accepts nested braces; 14 rejects them itself.
  ['*.{ts,{js,tsx}}', FILTER_TREE.toSorted()],
  ['{src/{deep/**,a.ts},top.*}', ['src/a.ts', 'src/deep/b.tsx', 'top.js', 'top.ts']],
]

const hitFiles = (out: string) =>
  out === 'No matches.' ? [] : lines(out).map((l) => l.split(':')[0]).sort()

describe.each([
  ['walker', () => (noRipgrep(), createGrepTool())],
  [
    'docker without rg',
    () => {
      noRipgrep()
      process.env.PATH = `${process.env.PATH}:/usr/bin:/bin`
      return createGrepTool(scriptDocker())
    },
  ],
])('Grep glob filter: %s', (_name, makeTool) => {
  test.each(FILTER_CASES)('%s', async (glob, expected) => {
    const tool = makeTool()
    const root = tempDir()
    for (const rel of FILTER_TREE) put(root, rel, 'TOKEN\n')
    const out = await tool.execute({ pattern: 'TOKEN', glob }, makeCtx(root))
    expect(hitFiles(out)).toEqual(expected)
  })

  test.each([
    '{a',
    '[a',
    '[z-a]',
    'a\\',
  ])('%s is an invalid glob', async (glob) => {
    const tool = makeTool()
    const root = tempDir()
    put(root, 'top.ts', 'TOKEN\n')
    expect(await tool.execute({ pattern: 'TOKEN', glob }, makeCtx(root))).toBe(
      `Grep failed: invalid glob: ${glob}`,
    )
  })

  test('is relative to the search path, and applies to a single file', async () => {
    const tool = makeTool()
    const root = tempDir()
    for (const rel of FILTER_TREE) put(root, rel, 'TOKEN\n')
    const sub = await tool.execute({ pattern: 'TOKEN', path: 'src', glob: 'deep/*' }, makeCtx(root))
    expect(hitFiles(sub)).toEqual(['src/deep/b.tsx'])
    const one = { pattern: 'TOKEN', path: 'src/a.ts' }
    expect(await tool.execute({ ...one, glob: '*.ts' }, makeCtx(root))).toBe('src/a.ts:1:TOKEN')
    expect(await tool.execute({ ...one, glob: '*.js' }, makeCtx(root))).toBe(
      'No matches: the glob "*.js" excludes src/a.ts, so it was not searched.',
    )
  })

  test('filters before the output limit', async () => {
    const tool = makeTool()
    const root = tempDir()
    put(root, 'a.log', `TOKEN ${'p'.repeat(1000)}\n`.repeat(3000))
    put(root, 'z.ts', 'TOKEN\n')
    const out = await tool.execute({ pattern: 'TOKEN', glob: '*.ts' }, makeCtx(root))
    expect(out).toBe('z.ts:1:TOKEN')
  })
})

describe('Grep glob filter: rg arguments', () => {
  const report = `echo "./src/a.ts:1:$(basename "$PWD")"
prev=''
for a in "$@"; do [ "$prev" = '--glob' ] && echo "./glob:1:$a"; prev=$a; done`

  test.each([
    ['local', () => createGrepTool()],
    ['docker', () => createGrepTool(scriptDocker())],
  ])('%s runs rg in the search root, with the filter before the ignore rules', async (_n, make) => {
    fakeRipgrep(report)
    const root = tempDir()
    put(root, 'pkg/src/a.ts')
    const out = await make().execute(
      { pattern: 'x', path: 'pkg', glob: 'src/*.ts' },
      makeCtx(root),
    )
    const got = out.split('\n')
    expect(got[0]).toBe('pkg/src/a.ts:1:pkg')
    expect(got[1]).toBe('pkg/glob:1:src/*.ts')
    expect(got[2]).toBe('pkg/glob:1:!node_modules')
  })
})

describe('Grep glob filter', () => {
  test('a run of stars does not backtrack for seconds', () => {
    const started = Date.now()
    expect(compileFileFilter('*******b').matches('a'.repeat(100))).toBe(false)
    expect(Date.now() - started).toBeLessThan(1_000)
  }, 60_000)

  test.each([
    ['local', () => createGrepTool()],
    ['docker', () => createGrepTool(scriptDocker())],
  ])('%s: rg gets a nested glob and its verdict is reported', async (_name, make) => {
    const root = tempDir()
    fakeRipgrep(`echo 'rg: nested alternate groups are not allowed' >&2\nexit 2`)
    const out = await make().execute({ pattern: 'x', glob: '{a,{b,c}}' }, makeCtx(root))
    expect(out).toBe('Grep failed: rg: nested alternate groups are not allowed')
  })
})

describe('rg failures', () => {
  test.each([
    ['local', () => createGrepTool()],
    ['docker', () => createGrepTool(scriptDocker())],
  ])('%s: an error status or a signal is never "no matches"', async (_name, make) => {
    const root = tempDir()
    for (const body of ['exit 3', 'kill -9 $$']) {
      fakeRipgrep(body)
      expect(await make().execute({ pattern: 'x' }, makeCtx(root))).toMatch(/^Grep failed:/)
      fakeRipgrep(`echo 'a.ts:1:x'\n${body}`)
      const partial = await make().execute({ pattern: 'x' }, makeCtx(root))
      expect(partial).toMatch(/^a\.ts:1:x\n\[search incomplete: /)
    }
  })

  test.each([
    ['local', () => createGrepTool()],
    ['docker', () => createGrepTool(scriptDocker())],
  ])('%s: exit 2 keeps the matches it printed', async (_name, make) => {
    const root = tempDir()
    fakeRipgrep(`echo 'a.ts:1:x'\necho 'locked: Permission denied' >&2\nexit 2`)
    const out = await make().execute({ pattern: 'x' }, makeCtx(root))
    expect(out).toMatch(/^a\.ts:1:x\n\[search incomplete: .*Permission denied/)
  })
})
