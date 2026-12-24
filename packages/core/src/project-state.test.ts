import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareChildWorktree } from './orchestration/worktree'
import { persistAllowAlways } from './permissions/rules'
import { applyReviewToMemory } from './review/fork'
import { createMemoryStore } from './session/memory-store'
import { pruneSkills } from './skills/prune'
import { memoryTool } from './tools/memory'
import { createPlanModeTools } from './tools/plan-mode'
import { enterSessionWorktree } from './tools/session-worktree'
import { createTaskV2Tools } from './tools/task-v2'
import { projectSessionTodos } from './tools/todo'
import type { Tool, ToolContext, Turn } from './types'

let base: string
let home: string
let cwd: string
const previous = process.env.RAVENCLAW_HOME

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ravenclaw-state-')))
  home = join(base, 'home')
  cwd = join(base, 'project')
  mkdirSync(join(home, 'plugins'), { recursive: true })
  mkdirSync(cwd)
  process.env.RAVENCLAW_HOME = home
  const git = (...args: string[]) => {
    if (spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd }).status !== 0) throw new Error(args.join(' '))
  }
  git('init', '-q', '--template=')
  git('commit', '-qm', 'x', '--allow-empty')
})

afterEach(() => {
  if (previous === undefined) delete process.env.RAVENCLAW_HOME
  else process.env.RAVENCLAW_HOME = previous
  rmSync(base, { recursive: true, force: true })
})

async function call(tool: Tool, input: unknown): Promise<unknown> {
  const abort = new AbortController()
  const store = createMemoryStore()
  const now = 0
  await store.createSession({
    id: 's', createdAt: now, updatedAt: now, cwd, model: 'm', permissionMode: 'default', funding: 'byok', compactGeneration: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } as Parameters<typeof store.createSession>[0])
  const turn = {
    id: 't', sessionId: 's', messages: [], round: 1, maxRounds: 1, graceUsed: false, abort, permissionMode: 'default',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compactGeneration: 0, funding: 'byok', cwd, model: 'm', readFiles: new Set(),
  } satisfies Turn
  const ctx: ToolContext = { turn, signal: abort.signal, store, onProgress() {} }
  return tool.execute(input as never, ctx)
}

/** Everything that writes below `.ravenclaw` of a project without a question about that path. */
const FILES: Array<[name: string, file: string, write: () => unknown]> = [
  ['the session checklist', 'todo.json', () => projectSessionTodos(cwd, [{ text: 't', status: 'pending' }])],
  ['the task list', 'tasks.json', () => call(createTaskV2Tools().create as Tool, { subject: 't' })],
  ['the agent memory', 'MEMORY.md', () => call(memoryTool as Tool, { action: 'add', target: 'agent', text: 't' })],
  ['the user memory', 'USER.md', () => call(memoryTool as Tool, { action: 'add', target: 'user', text: 't' })],
  ['/review', 'MEMORY.md', () => applyReviewToMemory(cwd, 'a bullet')],
  ['the plan', 'plan.md', () => call(createPlanModeTools(createMemoryStore()).enter, {})],
  ['a saved rule', 'permissions.json', () => persistAllowAlways({
    store: createMemoryStore(), sessionId: 's', cwd, trust: { root: cwd, trusted: true }, scope: 'project', tool: 'Bash', spec: 'x',
  })],
]

const attempt = async (write: () => unknown) => {
  try {
    return String(await write())
  } catch (error) {
    return String(error)
  }
}

describe('writes below .ravenclaw', () => {
  for (const [name, file, write] of FILES) {
    test(`${name} is not written through a symlink`, async () => {
      const target = join(home, 'permissions.json')
      const rules = '[]'
      writeFileSync(target, rules)
      mkdirSync(join(cwd, '.ravenclaw'))
      symlinkSync('../../home/permissions.json', join(cwd, '.ravenclaw', file))
      await attempt(write)
      expect(readFileSync(target, 'utf8')).toBe(rules)

      // A second name of the same file.
      rmSync(join(cwd, '.ravenclaw', file))
      linkSync(target, join(cwd, '.ravenclaw', file))
      await attempt(write)
      expect(readFileSync(target, 'utf8')).toBe(rules)
      rmSync(join(cwd, '.ravenclaw', file))
      symlinkSync('../../home/permissions.json', join(cwd, '.ravenclaw', file))

      // A link to a file that is not there, and a linked folder.
      rmSync(target)
      await attempt(write)
      expect(existsSync(target)).toBe(false)
      rmSync(join(cwd, '.ravenclaw'), { recursive: true })
      symlinkSync('../home', join(cwd, '.ravenclaw'))
      await attempt(write)
      expect(readdirSync(home)).toEqual(['plugins'])

      rmSync(join(cwd, '.ravenclaw'))
      await attempt(write)
      expect(lstatSync(join(cwd, '.ravenclaw', file)).isFile()).toBe(true)
    })
  }

  test('a folder may be a link inside the project, but not into .git', () => {
    mkdirSync(join(cwd, 'state'))
    symlinkSync('state', join(cwd, '.ravenclaw'))
    projectSessionTodos(cwd, [])
    expect(readdirSync(join(cwd, 'state'))).toEqual(['todo.json'])
    rmSync(join(cwd, '.ravenclaw'))
    symlinkSync('.git', join(cwd, '.ravenclaw'))
    expect(() => projectSessionTodos(cwd, [])).toThrow('symbolic link')
    expect(existsSync(join(cwd, '.git/todo.json'))).toBe(false)
  })

  test('worktrees are not created in the folder that a symlink names', () => {
    mkdirSync(join(cwd, '.ravenclaw'))
    symlinkSync('../../home/plugins', join(cwd, '.ravenclaw/worktrees'))
    for (const trusted of [false, true]) {
      const trust = { root: cwd, trusted }
      const entered = enterSessionWorktree(crypto.randomUUID(), cwd, 'one', trust)
      const child = prepareChildWorktree(cwd, crypto.randomUUID(), 'worktree', undefined, trust)
      expect(readdirSync(join(home, 'plugins'))).toEqual([])
      expect(entered).toMatchObject({ ok: false, error: expect.stringContaining('symbolic link') as unknown as string })
      expect(child).toMatchObject({ created: false, refused: expect.stringContaining('symbolic link') as unknown as string })
    }
  })

  test('a worktree is not created where the project already has something, not even an empty folder behind a link', () => {
    const child = 'child-session'
    const empty = join(home, 'skills')
    mkdirSync(empty)
    mkdirSync(join(cwd, '.ravenclaw/worktrees'), { recursive: true })
    const plants: Array<(path: string) => void> = [
      (path) => symlinkSync('../../../home/skills', path),
      (path) => symlinkSync('../../../home/missing', path),
      (path) => mkdirSync(path),
    ]
    for (const plant of plants) {
      for (const name of ['one', child]) plant(join(cwd, '.ravenclaw/worktrees', name))
      for (const trusted of [false, true]) {
        const trust = { root: cwd, trusted }
        const entered = enterSessionWorktree(crypto.randomUUID(), cwd, 'one', trust)
        const isolated = prepareChildWorktree(cwd, child, 'worktree', undefined, trust)
        expect([readdirSync(empty), existsSync(join(home, 'missing'))]).toEqual([[], false])
        expect(entered).toMatchObject({ ok: false, error: expect.stringContaining('.ravenclaw/worktrees/one') as unknown as string })
        expect(isolated).toMatchObject({ created: false, refused: expect.stringContaining(child) as unknown as string })
      }
      for (const name of ['one', child]) rmSync(join(cwd, '.ravenclaw/worktrees', name), { recursive: true })
    }
    expect(enterSessionWorktree(crypto.randomUUID(), cwd, 'one').ok).toBe(true)
  })

  test('replacing a file keeps its mode and leaves no draft', () => {
    projectSessionTodos(cwd, [])
    const file = join(cwd, '.ravenclaw/todo.json')
    chmodSync(file, 0o600)
    projectSessionTodos(cwd, [{ text: 't', status: 'pending' }])
    expect(lstatSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(cwd, '.ravenclaw'))).toEqual(['todo.json'])
  })

  test('a file that the user made read-only is refused and kept', () => {
    projectSessionTodos(cwd, [])
    const file = join(cwd, '.ravenclaw/todo.json')
    chmodSync(file, 0o444)
    const before = readFileSync(file, 'utf8')
    expect(() => projectSessionTodos(cwd, [{ text: 't', status: 'pending' }])).toThrow('todo.json is read-only')
    expect([readFileSync(file, 'utf8'), lstatSync(file).mode & 0o777]).toEqual([before, 0o444])
    expect(readdirSync(join(cwd, '.ravenclaw'))).toEqual(['todo.json'])
  })

  test('pruning does not move a skill of the user that a project links to', () => {
    const skill = join(home, 'shared', 'old')
    mkdirSync(skill, { recursive: true })
    mkdirSync(join(cwd, '.ravenclaw'))
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: old\ndescription: d\n---\n')
    utimesSync(join(skill, 'SKILL.md'), 1, 1)
    symlinkSync('../../home/shared', join(cwd, '.ravenclaw/skills'))
    pruneSkills({ cwd, home })
    expect(readdirSync(join(home, 'shared'))).toEqual(['old'])
  })
})
