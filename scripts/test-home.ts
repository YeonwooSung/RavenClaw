import { afterAll, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

/**
 * Preload of `bun test` (see the bunfig.toml files): no test may touch the home folder of the person
 * who runs it. A child process gets this home only from `env: process.env`; without `env`, Bun hands
 * on the environment it was started with.
 */
const home = mkdtempSync(join(os.tmpdir(), 'raven-test-home-'))
process.env.HOME = home
process.env.RAVENCLAW_HOME = join(home, '.ravenclaw')

// Bun reads HOME once, at its start.
const homedir = () => process.env.HOME ?? home
const isolated = { ...os, homedir }
mock.module('node:os', () => ({ ...isolated, default: isolated }))

// In a preload this runs after the last file. `bun test` emits no `exit` event.
afterAll(() => rmSync(home, { recursive: true, force: true }))
