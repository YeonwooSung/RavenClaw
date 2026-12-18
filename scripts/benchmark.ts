// Run only inside a disposable environment. Generated JS is untrusted.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRavenSession, type Provider } from '../packages/sdk/src'
import {
  applyPatchTool,
  createSqliteStore,
  editTool,
  globTool,
  grepTool,
  listDirTool,
  readTool,
  resumeSession,
  writeTool,
} from '../packages/core/src'

type Task = {
  id: string
  files: Record<string, string>
  targets: string[]
  request: string
  expected: (n: number) => number
  reference: string[]
  scenario?: 'retry' | 'resume' | 'compact'
}

export function tasks(): Task[] {
  const cases: Task[] = []
  for (let k = 1; k <= 20; k++) {
    const single = (
      group: string,
      request: string,
      bug: string,
      fix: string,
      expected: Task['expected'],
      scenario?: Task['scenario']
    ) => {
      cases.push({
        id: group + '-' + k,
        request,
        expected,
        files: { 'score.js': 'function score(x){return ' + bug + '}' },
        targets: ['score.js'],
        reference: ['function score(x){return ' + fix + '}'],
        ...(scenario ? { scenario } : {}),
      })
    }
    if (k % 2)
      single(
        'bug',
        'Cap at ' + k + ' while preserving negatives.',
        'Math.max(x,' + k + ')',
        'Math.min(x,' + k + ')',
        (x) => Math.min(x, k)
      )
    else
      single(
        'bug',
        'Round x down to the nearest multiple of ' + k,
        'Math.trunc(x/' + k + ')*' + k,
        'Math.floor(x/' + k + ')*' + k,
        (x) => Math.floor(x / k) * k
      )
    const op = k % 2 ? '*' : '+'
    cases.push({
      id: 'feature-' + k,
      files: {
        'policy.js': 'function adjust(x){return x}',
        'score.js': 'function score(x){return x}',
      },
      request:
        'Implement adjust(x) = x ' +
        op +
        k +
        ' in policy.js and use it in score.js. score returns adjust(x) clamped to [0,100]. Both scripts share global scope.',
      targets: ['policy.js', 'score.js'],
      reference: [
        'function adjust(x){return x' + op + k + '}',
        'function score(x){return Math.max(0,Math.min(100,adjust(x)))}',
      ],
      expected: (x) => Math.max(0, Math.min(100, op === '*' ? x * k : x + k)),
    })
    if (k <= 15) {
      single(
        'recovery',
        'Implement the pending bonus rule. First inspect score.js and report the missing requirement. Wait for the failing integration example before editing.',
        'x',
        'x+' + k,
        (x) => x + k,
        'retry'
      )
      single(
        'refactor',
        'Replace the conditional in score with Math.max, preserving behavior.',
        'x<' + k + '?' + k + ':x',
        'Math.max(x,' + k + ')',
        (x) => Math.max(x, k)
      )
    }
    if (k <= 10) {
      const target = 'modules/m' + k * 37 + '/score.js'
      const files: Record<string, string> = {}
      for (let i = 0; i < 400; i++)
        files['modules/m' + i + '/score.js'] = '// tenant ' + i + '\nfunction score(x){return x}'
      files[target] = '// tenant orchid\nfunction score(x){return x}'
      cases.push({
        id: 'search-' + k,
        files,
        targets: [target],
        request:
          'Only tenant orchid should deduct ' +
          k +
          ' from x. Locate its script by tenant comment and preserve that comment.',
        reference: ['// tenant orchid\nfunction score(x){return x-' + k + '}'],
        expected: (x) => x - k,
      })
      single(
        'context',
        'Remember the deferred requirement: score must return x squared plus ' +
          k +
          '. Wait until asked to implement.',
        'x',
        'x*x+' + k,
        (x) => x * x + k,
        'compact'
      )
      single(
        'resume',
        'Plan a change to score: return absolute value of x minus ' +
          k +
          ' (subtract after abs). Do not edit yet.',
        'x',
        'Math.abs(x)-' + k,
        (x) => Math.abs(x) - k,
        'resume'
      )
    }
  }
  return cases
}

const inputs = [-101, -23, -1, 0, 1, 2, 7, 13, 24, 99, 112]
function git(cwd: string, ...args: string[]) {
  const out = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (out.status !== 0) throw new Error('git failed: ' + args[0])
  return out.stdout.trim()
}

export function fixture(task: Task) {
  const root = mkdtempSync(join(tmpdir(), 'raven-bench-'))
  const cwd = join(root, 'repo')
  const home = join(root, 'home')
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  try {
    mkdirSync(home)
    for (const [path, content] of Object.entries(task.files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true })
      writeFileSync(join(cwd, path), content)
    }
    git(cwd, 'init', '-q')
    git(cwd, 'add', '.')
    git(
      cwd,
      '-c',
      'user.name=Bench',
      '-c',
      'user.email=bench@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'baseline'
    )
    return { cwd, home, cleanup }
  } catch (e) {
    cleanup()
    throw e
  }
}

export function grade(task: Task, cwd: string) {
  const changed = git(cwd, 'diff', '--name-only', 'HEAD').split('\n').sort()
  if (
    JSON.stringify(changed) !== JSON.stringify([...task.targets].sort()) ||
    git(cwd, 'ls-files', '--others')
  )
    return false
  const source = task.targets.map((path) => readFileSync(join(cwd, path), 'utf8')).join('\n')
  if (task.id.startsWith('refactor') && (!source.includes('Math.max') || /\?|\bif\b/.test(source)))
    return false
  if (task.id.startsWith('search') && !source.includes('// tenant orchid')) return false
  // The parent retains the oracle. No test files or expected outputs enter the workspace.
  const check = task.id.startsWith('feature-') ? '[score(x),adjust(x)]' : 'score(x)'
  const k = Number(task.id.split('-')[1])
  const expected = inputs.map((x) =>
    task.id.startsWith('feature-') ? [task.expected(x), k % 2 ? x * k : x + k] : task.expected(x)
  )
  const probe =
    'const vm=require("node:vm");process.stdout.write(vm.runInNewContext(require("node:fs").readFileSync(0,"utf8"),Object.create(null),{timeout:500,contextCodeGeneration:{strings:false,wasm:false}}))'
  const result = spawnSync('node', ['--max-old-space-size=64', '-e', probe], {
    cwd,
    env: { PATH: process.env.PATH },
    timeout: 2000,
    killSignal: 'SIGKILL',
    encoding: 'utf8',
    input: source + '\n;JSON.stringify(' + JSON.stringify(inputs) + '.map(x=>' + check + '))',
  })
  return result.status === 0 && result.stdout === JSON.stringify(expected)
}

export async function run(task: Task, model: string, provider?: Provider) {
  const { cwd, home, cleanup } = fixture(task)
  const start = Date.now()
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const options = {
    cwd,
    home,
    flags: { model },
    ...(provider ? { provider } : {}),
    tools: [readTool, grepTool, globTool, listDirTool, editTool, writeTool, applyPatchTool],
    permissionMode: 'acceptEdits' as const,
  }
  let session: Awaited<ReturnType<typeof createRavenSession>> | undefined
  const reasons: string[] = []
  try {
    session = await createRavenSession(options)
    async function submit(prompt: string) {
      const stream = session!.submit(prompt)
      for (;;) {
        const event = await stream.next()
        if (event.done) {
          reasons.push(event.value.reason)
          return
        }
        if (event.value.type === 'usage') {
          for (const key of Object.keys(usage) as (keyof typeof usage)[])
            usage[key] += event.value.usage[key]
        }
      }
    }
    await submit(
      'Use plain JS scripts defining global score(x) for integers. Only modify necessary source files. Checks are run externally. ' +
        task.request
    )
    if (task.scenario === 'retry') {
      if (!grade(task, cwd)) {
        await submit(
          'Integration test failed: score(4) should equal ' +
            task.expected(4) +
            '. Apply that same additive bonus for all integers now.'
        )
      }
    }
    if (task.scenario === 'compact' || task.scenario === 'resume') {
      const id = session.engine.session.id
      await session.close()
      session = undefined
      const store = createSqliteStore(join(home, 'state.db'))
      const restored = await (async () => {
        try {
          if (task.scenario === 'compact') {
            // Synthetic unrelated history pushes the requirement outside the protected tail.
            for (let i = 0; i < 16; i++) {
              await store.persistUser(id, {
                id: crypto.randomUUID(),
                role: 'user',
                createdAt: Date.now(),
                blocks: [
                  {
                    type: 'text',
                    text: 'Archive log ' + i + '\n' + 'pipeline healthy\n'.repeat(100),
                  },
                ],
              })
              await store.persistAssistant(id, {
                id: crypto.randomUUID(),
                role: 'assistant',
                createdAt: Date.now(),
                blocks: [{ type: 'text', text: 'Archived.' }],
              })
            }
          }
          return await resumeSession(store, id)
        } finally {
          ;(store as typeof store & { close(): void }).close()
        }
      })()
      session = await createRavenSession({ ...options, ...restored })
      if (task.scenario === 'compact') {
        const before = session.engine.session.compactGeneration
        await session.engine.compactNow()
        if (session.engine.session.compactGeneration <= before)
          throw new Error('compaction did not occur')
      }
      await submit('Implement the deferred score requirement now.')
    }
    return {
      id: task.id,
      model: session.engine.session.model,
      usage,
      reasons,
      passed: grade(task, cwd),
      ms: Date.now() - start,
    }
  } finally {
    try {
      await session?.close()
    } finally {
      cleanup()
    }
  }
}

if (import.meta.main) {
  const [selection, model] = process.argv.slice(2)
  const selected = tasks().filter(
    (t) => selection === 'all' || selection === t.id || selection === t.id.split('-')[0]
  )
  if (!selected.length || !model)
    throw new Error('usage: bun scripts/benchmark.ts <id|group|all> <model>')
  for (const task of selected) {
    const result = await run(task, model)
    console.log(JSON.stringify(result))
    if (!result.passed) process.exitCode = 1
  }
}
