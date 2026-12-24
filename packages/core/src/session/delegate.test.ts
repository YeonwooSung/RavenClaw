import { describe, expect, test } from 'bun:test'
import { delegateSessionEngine } from './delegate'

describe('delegateSessionEngine', () => {
  test('forwards members it does not name, keeps getters live, and applies overrides', async () => {
    let session = 'first'
    const inner = {
      get session() {
        return session
      },
      addedLater(n: number) {
        return this.session + n
      },
      callsSibling() {
        return this.addedLater(2)
      },
      async close() {},
    }
    let closed = 0
    const outer = delegateSessionEngine(inner, {
      async close() {
        closed += 1
      },
    })
    session = 'second'
    const { addedLater, callsSibling } = outer
    expect(outer.session).toBe('second')
    expect(addedLater(1)).toBe('second1')
    expect(callsSibling()).toBe('second2')
    await outer.close()
    expect(closed).toBe(1)
    // Hosts wrap a wrapper (serve taps the CLI engine), so it must survive another pass.
    const twice = delegateSessionEngine(outer, {})
    session = 'third'
    // Methods stay assignable, as on a plain engine object.
    expect(Object.getOwnPropertyDescriptor(twice, 'addedLater')?.writable).toBe(true)
    expect(twice.session).toBe('third')
    expect({ ...twice }.addedLater(3)).toBe('third3')
  })
})
