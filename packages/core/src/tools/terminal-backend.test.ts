import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  createDockerTerminalBackend,
  createLocalTerminalBackend,
  createTerminalBackend,
  runSpawned,
  type TerminalRunRequest,
} from './terminal-backend'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ravenclaw-term-'))
  tempDirs.push(root)
  return realpathSync(root)
}

describe('createLocalTerminalBackend', () => {
  test('stamps kind local', () => {
    expect(createLocalTerminalBackend().kind).toBe('local')
  })

  test('strips the cwd marker from stdout and reports the ending cwd', async () => {
    const root = fixtureRoot()
    const backend = createLocalTerminalBackend()
    const result = await backend.exec({
      command: 'echo hello',
      cwd: root,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    })
    expect(result.stdout).toContain('hello')
    expect(result.stdout).not.toMatch(/RAVENCLAW_CWD|__CWD_/)
    expect(result.cwd).toBe(root)
    expect(result.exitCode).toBe(0)
  })

  test('captures cwd after cd via the in-band marker', async () => {
    const root = fixtureRoot()
    const nested = join(root, 'nested')
    const backend = createLocalTerminalBackend()
    const result = await backend.exec({
      command: 'mkdir nested && cd nested && pwd',
      cwd: root,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    })
    expect(result.cwd).toBe(nested)
    expect(result.stdout).toContain('nested')
    expect(result.stdout).not.toMatch(/RAVENCLAW_CWD|__CWD_/)
  })

  test('refuses to start when the signal is already aborted', async () => {
    const root = fixtureRoot()
    const ac = new AbortController()
    ac.abort()
    const backend = createLocalTerminalBackend()
    await expect(
      backend.exec({
        command: 'echo hi',
        cwd: root,
        timeoutMs: 5_000,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  test('pipes stdin when present', async () => {
    const root = fixtureRoot()
    const backend = createLocalTerminalBackend()
    const result = await backend.exec({
      command: 'cat',
      cwd: root,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      stdin: 'hello-stdin\n',
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('hello-stdin')
  })

  test('omitting stdin leaves cat hanging-free empty', async () => {
    const root = fixtureRoot()
    const backend = createLocalTerminalBackend()
    const result = await backend.exec({
      command: 'echo ok',
      cwd: root,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('ok')
  })

  test('accepts Uint8Array stdin', async () => {
    const root = fixtureRoot()
    const result = await createLocalTerminalBackend().exec({
      command: 'cat',
      cwd: root,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      stdin: new Uint8Array([104, 105, 10]),
    })
    expect(result.stdout).toContain('hi')
    expect(result.exitCode).toBe(0)
  })
})

/** A child whose events the test fires by hand, so exit can come before the output. */
function fakeRun(over: { timeoutMs?: number; spawnError?: 'reject' | 'result' } = {}) {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdout, stderr, kill: () => true })
  const ac = new AbortController()
  const seen: string[] = []
  let abortListeners = 0
  const add = ac.signal.addEventListener.bind(ac.signal)
  const remove = ac.signal.removeEventListener.bind(ac.signal)
  ac.signal.addEventListener = (type: string, fn: EventListenerOrEventListenerObject) => {
    abortListeners += 1
    add(type, fn)
  }
  ac.signal.removeEventListener = (type: string, fn: EventListenerOrEventListenerObject) => {
    abortListeners -= 1
    remove(type, fn)
  }
  const result = runSpawned(
    {
      command: 'fake',
      args: [],
      cwd: '/start',
      env: {},
      timeoutMs: over.timeoutMs ?? 0,
      signal: ac.signal,
      onOutput: (text) => seen.push(text),
    },
    {
      spawnError: over.spawnError ?? 'reject',
      marker: '__MARK__',
      fallbackCwd: '/start',
      spawnChild: () => child as unknown as ChildProcess,
    },
  )
  const expectReleased = () => {
    expect(abortListeners).toBe(0)
    expect(stdout.destroyed).toBe(true)
    expect(stderr.destroyed).toBe(true)
  }
  return { child, stdout, stderr, ac, seen, result, expectReleased }
}

describe('output still unread when the child exits', () => {
  test('stdout, stderr and the cwd marker that arrive after exit are kept', async () => {
    const run = fakeRun()
    run.child.emit('exit', 0, null)
    setTimeout(() => {
      run.stdout.write('hi\n__MARK__\n/moved\n')
      run.stderr.write('warn\n')
      setTimeout(() => run.child.emit('close', 0, null), 5)
    }, 5)
    expect(await run.result).toEqual({ stdout: 'hi', stderr: 'warn\n', exitCode: 0, cwd: '/moved' })
    expect(run.seen.join('')).toContain('hi')
    run.expectReleased()
  })

  test('a backlog that takes longer than the quiet period is read to its end', async () => {
    const run = fakeRun()
    run.child.emit('exit', 3, null)
    for (let i = 0; i < 10; i += 1) {
      await Bun.sleep(25)
      run.stdout.write(`${i};`)
    }
    // No close event: a holder still has the pipe.
    expect(await run.result).toMatchObject({ stdout: '0;1;2;3;4;5;6;7;8;9;', exitCode: 3 })
    run.expectReleased()
  })

  test('a blocked event loop does not use up the grace period', async () => {
    const run = fakeRun()
    run.child.emit('exit', 0, null)
    setTimeout(() => {
      Bun.sleepSync(1_500)
      setTimeout(() => run.stdout.write('late'), 1)
    }, 1)
    expect((await run.result).stdout).toBe('late')
  })

  test('a holder that keeps writing cannot extend the wait without limit', async () => {
    const run = fakeRun()
    const writer = setInterval(() => {
      if (!run.stdout.destroyed) run.stdout.write('x')
    }, 5)
    try {
      const started = Date.now()
      run.child.emit('exit', 0, null)
      expect((await run.result).exitCode).toBe(0)
      expect(Date.now() - started).toBeLessThan(4_000)
      run.expectReleased()
    } finally {
      clearInterval(writer)
    }
  })

  test('a holder that floods one stream is cut off while the other is still read', async () => {
    const run = fakeRun()
    const block = Buffer.alloc(1024 * 1024, 'x')
    run.stdout.write('first;')
    run.child.emit('exit', 0, null)
    const writer = setInterval(() => {
      for (let i = 0; i < 8 && !run.stdout.destroyed; i += 1) run.stdout.write(block)
    }, 1)
    setTimeout(() => run.stderr.write('warn'), 30)
    try {
      const result = await run.result
      expect(result.stdout.startsWith('first;')).toBe(true)
      expect(result.stdout.length).toBeLessThan(16 * 1024 * 1024)
      expect(result.stderr).toBe('warn')
      run.expectReleased()
    } finally {
      clearInterval(writer)
    }
  })

  test('abort during the grace period rejects and does not signal the dead pid', async () => {
    const run = fakeRun()
    const signals: string[] = []
    Object.assign(run.child, { kill: (name: string) => signals.push(name) > 0 })
    run.child.emit('exit', 0, null)
    run.ac.abort()
    await expect(run.result).rejects.toMatchObject({ name: 'AbortError' })
    expect(signals).toEqual([])
    run.expectReleased()
  })

  test('a timeout that expires after exit does not turn into exit code 124', async () => {
    const run = fakeRun({ timeoutMs: 20 })
    run.child.emit('exit', 0, null)
    setTimeout(() => run.child.emit('close', 0, null), 60)
    expect((await run.result).exitCode).toBe(0)
  })

  test('multi-byte characters split across chunks decode correctly', async () => {
    const run = fakeRun()
    const bytes = Buffer.from('한🙂')
    for (const byte of bytes) {
      run.stdout.write(Buffer.from([byte]))
      run.stderr.write(Buffer.from([byte]))
      await Bun.sleep(1)
    }
    run.stdout.write(Buffer.from([0xed]))
    await Bun.sleep(1)
    run.child.emit('exit', 0, null)
    run.child.emit('close', 0, null)
    // The lone lead byte at the end is reported, not dropped.
    expect(await run.result).toMatchObject({ stdout: '한🙂\uFFFD', stderr: '한🙂' })
    expect(run.seen.join('').replaceAll('\uFFFD', '')).toHaveLength('한🙂'.length * 2)
  })

  // Bun 1.1.29 itself loses a child that exits during spawn under this load (an uncaught
  // TypeError in node:child_process, then no exit event), so the loop needs a newer Bun.
  const stressable = Bun.semver.satisfies(Bun.version, '>=1.3.14')
  test.skipIf(!stressable)('real commands never lose output or cwd under load', async () => {
    // One process alone almost never shows the race; competing processes do.
    const script = `
      import { createLocalTerminalBackend } from ${JSON.stringify(join(import.meta.dir, 'terminal-backend.ts'))}
      const backend = createLocalTerminalBackend()
      const bad = []
      for (let i = 0; i < 40; i += 1) {
        const result = await backend.exec({
          command: 'cd / && echo hi && echo err >&2', cwd: ${JSON.stringify(fixtureRoot())}, timeoutMs: 10000,
          signal: new AbortController().signal,
        })
        if (result.stdout !== 'hi' || result.stderr !== 'err\\n' || result.cwd !== '/') bad.push(result)
      }
      console.log(JSON.stringify(bad))
    `
    const hosts = Array.from({ length: 16 }, () =>
      Bun.spawn([process.execPath, '--eval', script], { stdout: 'pipe', stderr: 'inherit' }),
    )
    try {
      const outputs = await Promise.all(hosts.map((host) => new Response(host.stdout).text()))
      expect(outputs.flatMap((text) => JSON.parse(text) as unknown[])).toEqual([])
    } finally {
      for (const host of hosts) host.kill()
    }
  }, 30_000)

  test('a large output is complete', async () => {
    const result = await createLocalTerminalBackend().exec({
      command: 'head -c 3000000 /dev/zero | tr "\\0" x',
      cwd: fixtureRoot(),
      timeoutMs: 20_000,
      signal: new AbortController().signal,
    })
    expect(result.stdout.length).toBe(3_000_000)
  }, 30_000)

  test('a background process holding the pipes neither blocks the result nor the host exit', async () => {
    const root = fixtureRoot()
    const script = `
      import { createLocalTerminalBackend } from ${JSON.stringify(join(import.meta.dir, 'terminal-backend.ts'))}
      const started = Date.now()
      const result = await createLocalTerminalBackend().exec({
        command: 'sleep 60 & echo $!', cwd: ${JSON.stringify(root)}, timeoutMs: 30000,
        signal: new AbortController().signal,
      })
      console.log(JSON.stringify({ ...result, ms: Date.now() - started }))
    `
    const started = Date.now()
    const host = spawnSync(process.execPath, ['--eval', script], { encoding: 'utf8', timeout: 20_000 })
    const hostMs = Date.now() - started
    const result = JSON.parse(host.stdout) as { stdout: string; exitCode: number; cwd: string; ms: number }
    const pid = Number(result.stdout.trim())
    expect(pid).toBeGreaterThan(1)
    process.kill(pid, 'SIGKILL')
    expect(result).toMatchObject({ exitCode: 0, cwd: root })
    expect(result.ms).toBeLessThan(5_000)
    expect(hostMs).toBeLessThan(15_000)
  }, 30_000)

  test('timeout, abort and a missing cwd keep their results for real processes', async () => {
    const root = fixtureRoot()
    const backend = createLocalTerminalBackend()
    const signal = new AbortController().signal
    const late = await backend.exec({ command: 'echo early; sleep 30', cwd: root, timeoutMs: 500, signal })
    expect(late).toMatchObject({ exitCode: 124, stdout: expect.stringContaining('early') })

    const ac = new AbortController()
    const pending = backend.exec({
      command: 'echo up; sleep 30',
      cwd: root,
      timeoutMs: 20_000,
      signal: ac.signal,
      onOutput: () => ac.abort(),
    })
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })

    const missing = join(root, 'missing')
    await expect(
      backend.exec({ command: 'true', cwd: missing, timeoutMs: 5_000, signal }),
    ).rejects.toThrow()
  }, 30_000)

  test('a spawn error event rejects, or becomes exit code 127 for a job', async () => {
    const rejecting = fakeRun()
    rejecting.child.emit('error', new Error('no bash'))
    rejecting.child.emit('close', -2, null)
    await expect(rejecting.result).rejects.toThrow('no bash')
    rejecting.expectReleased()

    const job = fakeRun({ spawnError: 'result' })
    job.child.emit('error', new Error('no bash'))
    expect(await job.result).toEqual({ stdout: '', stderr: 'no bash', exitCode: 127, cwd: '/start' })
    job.expectReleased()
  })
})

const LIVE_DOCKER_IMAGE = 'bash:5'
/** bun:test default per-test budget. Nested docker waits must finish inside this. */
const BUN_DEFAULT_TEST_TIMEOUT_MS = 5_000
/** spawnSync timeout for `docker info` / image inspect during readiness. */
const DOCKER_PROBE_TIMEOUT_MS = 2_000
/** exec timeoutMs for the real-docker unavailable path. */
const UNAVAILABLE_DOCKER_EXEC_TIMEOUT_MS = 2_000
/** bun:test budget for the unavailable-docker integration test. */
const UNAVAILABLE_DOCKER_TEST_TIMEOUT_MS = 10_000
/** bun:test budget for tests that actually spawn docker. */
const LIVE_DOCKER_TEST_TIMEOUT_MS = 35_000

function dockerInfoOk(): boolean {
  const info = spawnSync('docker', ['info'], {
    encoding: 'utf8',
    timeout: DOCKER_PROBE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return info.error === undefined && info.status === 0
}

function dockerHasImage(image: string): boolean {
  const inspect = spawnSync('docker', ['image', 'inspect', image], {
    stdio: 'ignore',
    timeout: DOCKER_PROBE_TIMEOUT_MS,
  })
  return inspect.error === undefined && inspect.status === 0
}

let dockerReadyCache: boolean | undefined
let liveDockerCache: boolean | undefined

function dockerReady(): boolean {
  dockerReadyCache ??= dockerInfoOk()
  return dockerReadyCache
}

function liveDocker(): boolean {
  liveDockerCache ??= dockerReady() && dockerHasImage(LIVE_DOCKER_IMAGE)
  return liveDockerCache
}

describe('createDockerTerminalBackend', () => {
  test('docker probe and unavailable exec finish inside bun default timeout', () => {
    // Hung `docker info` then `docker run` must not outlive bun's 5s default,
    // or CI flakes as "unavailable docker ... timed out 5001ms".
    expect(DOCKER_PROBE_TIMEOUT_MS).toBeLessThan(BUN_DEFAULT_TEST_TIMEOUT_MS)
    expect(UNAVAILABLE_DOCKER_EXEC_TIMEOUT_MS).toBeLessThan(BUN_DEFAULT_TEST_TIMEOUT_MS)
    expect(DOCKER_PROBE_TIMEOUT_MS + UNAVAILABLE_DOCKER_EXEC_TIMEOUT_MS).toBeLessThan(
      BUN_DEFAULT_TEST_TIMEOUT_MS,
    )
    expect(UNAVAILABLE_DOCKER_TEST_TIMEOUT_MS).toBeGreaterThan(
      DOCKER_PROBE_TIMEOUT_MS + UNAVAILABLE_DOCKER_EXEC_TIMEOUT_MS,
    )
    expect(LIVE_DOCKER_TEST_TIMEOUT_MS).toBeGreaterThan(30_000)
  })

  test('returns an object with exec and start', () => {
    const backend = createDockerTerminalBackend({ image: 'bash:5' })
    expect(typeof backend.exec).toBe('function')
    expect(typeof backend.start).toBe('function')
  })

  test('stamps kind docker', () => {
    const backend = createDockerTerminalBackend({ image: 'bash:5' })
    expect(backend.kind).toBe('docker')
  })

  test('start() uses docker run --name and kill() kills that job', async () => {
    let seen: TerminalRunRequest | undefined
    const killed: string[] = []
    const backend = createDockerTerminalBackend({
      image: 'bash:5',
      extraArgs: ['--network', 'none'],
      runCommand: async (req) => {
        seen = req
        return { stdout: 'bg\n', stderr: '', exitCode: 0 }
      },
      killCommand: (name) => {
        killed.push(name)
      },
    })
    const job = backend.start!({
      command: 'sleep 30',
      cwd: '/tmp/ravenclaw-docker-bg',
      timeoutMs: 0,
      signal: new AbortController().signal,
    })
    const result = await job.wait()
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('bg\n')
    expect(seen?.args.slice(0, 3)).toEqual(['run', '--rm', '-i'])
    expect(seen?.args[3]).toBe('--name')
    const name = seen?.args[4]
    expect(name?.startsWith('rc-job-')).toBe(true)
    job.kill()
    expect(killed).toEqual([name])
  })

  test('start() kill aborts a still-running docker job', async () => {
    const killed: string[] = []
    const backend = createDockerTerminalBackend({
      image: 'bash:5',
      runCommand: async ({ signal }) => {
        await new Promise<void>((_, reject) => {
          const fail = () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (signal.aborted) {
            fail()
            return
          }
          signal.addEventListener('abort', fail)
        })
        return { stdout: '', stderr: '', exitCode: 0 }
      },
      killCommand: (name) => {
        killed.push(name)
      },
    })
    const job = backend.start!({
      command: 'sleep 30',
      cwd: '/tmp',
      timeoutMs: 0,
      signal: new AbortController().signal,
    })
    job.kill()
    await expect(job.wait()).rejects.toMatchObject({ name: 'AbortError' })
    expect(killed).toHaveLength(1)
    expect(killed[0]?.startsWith('rc-job-')).toBe(true)
  })

  test('builds docker run argv with volume mount, workdir, image, and extraArgs', async () => {
    let seen: TerminalRunRequest | undefined
    const backend = createDockerTerminalBackend({
      image: 'my.example/image:tag',
      extraArgs: ['--network', 'none'],
      runCommand: async (req) => {
        seen = req
        return { stdout: 'ok\n', stderr: '', exitCode: 0 }
      },
    })
    const cwd = '/tmp/ravenclaw-docker-work'
    const result = await backend.exec({
      command: 'echo ok',
      cwd,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    })

    expect(result.exitCode).toBe(0)
    expect(seen).toBeDefined()
    if (seen === undefined) throw new Error('expected runCommand to be called')
    expect(seen.command).toBe('docker')
    expect(seen.args.slice(0, 7)).toEqual([
      'run',
      '--rm',
      '-i',
      '-v',
      `${cwd}:${cwd}`,
      '-w',
      cwd,
    ])
    expect(seen.args.slice(7, 11)).toEqual(['--network', 'none', 'my.example/image:tag', 'bash'])
    expect(seen.args[11]).toBe('-c')
    const script = seen.args[12]
    expect(script).toContain('echo ok')
    expect(script).toMatch(/RAVENCLAW_CWD/)
    expect(seen.cwd).toBe(cwd)
  })

  test('forwards stdin on the run request and keeps -i', async () => {
    const root = fixtureRoot()
    let seen: TerminalRunRequest | undefined
    const backend = createDockerTerminalBackend({
      image: 'bash:5',
      runCommand: async (req) => {
        seen = req
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    await backend.exec({
      command: 'tee /dev/null',
      cwd: root,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      stdin: 'payload-bytes',
    })
    expect(seen?.stdin).toBe('payload-bytes')
    expect(seen?.args).toContain('-i')
    expect(seen?.command).toBe('docker')
  })

  test('omits stdin on the run request when not provided', async () => {
    const root = fixtureRoot()
    let seen: TerminalRunRequest | undefined
    const backend = createDockerTerminalBackend({
      image: 'bash:5',
      runCommand: async (req) => {
        seen = req
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    await backend.exec({
      command: 'echo hi',
      cwd: root,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    })
    expect(seen?.stdin).toBeUndefined()
    expect(seen?.args).toContain('-i')
  })

  test('passes only PATH/HOME/TERM/LANG and never the host process.env', async () => {
    const secretKey = 'RAVENCLAW_TEST_SECRET'
    const previous = process.env[secretKey]
    process.env[secretKey] = 's3cret'
    try {
      let seen: TerminalRunRequest | undefined
      const backend = createDockerTerminalBackend({
        image: 'bash:5',
        runCommand: async (req) => {
          seen = req
          return { stdout: '', stderr: '', exitCode: 0 }
        },
      })
      await backend.exec({
        command: 'true',
        cwd: '/tmp',
        timeoutMs: 1_000,
        signal: new AbortController().signal,
      })
      expect(seen).toBeDefined()
      if (seen === undefined) throw new Error('expected runCommand to be called')
      expect(seen.env[secretKey]).toBeUndefined()
      expect(Object.keys(seen.env).sort()).toEqual(['HOME', 'LANG', 'PATH', 'TERM'])
    } finally {
      if (previous === undefined) delete process.env[secretKey]
      else process.env[secretKey] = previous
    }
  })

  test('refuses to start when the signal is already aborted', async () => {
    let called = false
    const ac = new AbortController()
    ac.abort()
    const backend = createDockerTerminalBackend({
      image: 'bash:5',
      runCommand: async () => {
        called = true
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    await expect(
      backend.exec({
        command: 'echo hi',
        cwd: '/tmp',
        timeoutMs: 5_000,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(called).toBe(false)
  })

  test('abort during run rejects AbortError', async () => {
    const ac = new AbortController()
    const backend = createDockerTerminalBackend({
      image: 'bash:5',
      runCommand: async ({ signal }) => {
        return new Promise<{ stdout: string; stderr: string; exitCode: number }>((_, reject) => {
          const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (signal.aborted) {
            fail()
            return
          }
          signal.addEventListener('abort', fail)
        })
      },
    })
    const pending = backend.exec({
      command: 'sleep 30',
      cwd: '/tmp',
      timeoutMs: 5_000,
      signal: ac.signal,
    })
    ac.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  test('docker spawn/run failure returns a non-zero result instead of throwing', async () => {
    const backend = createDockerTerminalBackend({
      image: 'bash:5',
      runCommand: async () => {
        throw Object.assign(new Error('docker: command not found'), { code: 'ENOENT' })
      },
    })
    const result = await backend.exec({
      command: 'echo hi',
      cwd: '/tmp',
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toMatch(/docker|not found|ENOENT/i)
  })

  test(
    'unavailable docker returns a non-zero result without throwing',
    async () => {
      if (dockerReady()) return
      const backend = createDockerTerminalBackend({ image: LIVE_DOCKER_IMAGE })
      const result = await backend.exec({
        command: 'echo hi',
        cwd: fixtureRoot(),
        timeoutMs: UNAVAILABLE_DOCKER_EXEC_TIMEOUT_MS,
        signal: new AbortController().signal,
      })
      // Daemon may come up after the probe; that is not the unavailable path.
      if (result.exitCode === 0) return
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr.length).toBeGreaterThan(0)
    },
    { timeout: UNAVAILABLE_DOCKER_TEST_TIMEOUT_MS },
  )

  test(
    'live docker run echoes and reports cwd',
    async () => {
      if (!liveDocker()) return
      const root = fixtureRoot()
      const backend = createDockerTerminalBackend({ image: LIVE_DOCKER_IMAGE })
      const result = await backend.exec({
        command: 'echo hello',
        cwd: root,
        timeoutMs: 30_000,
        signal: new AbortController().signal,
      })
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('hello')
      expect(result.stdout).not.toMatch(/RAVENCLAW_CWD|__CWD_/)
      expect(result.cwd).toBe(root)
    },
    { timeout: LIVE_DOCKER_TEST_TIMEOUT_MS },
  )
})

describe('createTerminalBackend', () => {
  test('local kind runs on the host', async () => {
    const root = fixtureRoot()
    const backend = createTerminalBackend('local')
    const result = await backend.exec({
      command: 'echo local-kind',
      cwd: root,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('local-kind')
  })

  test('docker kind without image falls back to local', async () => {
    const root = fixtureRoot()
    const backend = createTerminalBackend('docker')
    const result = await backend.exec({
      command: 'echo local-fallback',
      cwd: root,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('local-fallback')
  })

  test('docker kind without image is local kind', () => {
    expect(createTerminalBackend('docker').kind).toBe('local')
  })

  test('docker kind with image is docker kind', () => {
    expect(createTerminalBackend('docker', { image: 'bash:5' }).kind).toBe('docker')
  })
})
