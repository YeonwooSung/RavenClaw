/**
 * Wrap an engine while replacing only `overrides`. Every other member is forwarded,
 * so a new `SessionEngine` member needs no change in any wrapper.
 *
 * Only the engine's own enumerable keys are forwarded (an engine is an object
 * literal; prototype members of a class instance would be lost). Forwarders are own
 * properties, so spreading the result keeps them. Methods are called on `engine`,
 * because hosts detach them and the engine uses `this`.
 */
export function delegateSessionEngine<E extends object>(engine: E, overrides: Partial<E>): E {
  const out = {} as E
  for (const key of Object.keys(engine) as (keyof E)[]) {
    const value = Object.getOwnPropertyDescriptor(engine, key)?.value as unknown
    Object.defineProperty(out, key, {
      enumerable: true,
      configurable: true,
      ...(typeof value === 'function'
        ? {
            writable: true,
            value: (...args: unknown[]) => Reflect.apply(engine[key] as typeof value, engine, args),
          }
        : { get: () => engine[key] }),
    })
  }
  return Object.defineProperties(out, Object.getOwnPropertyDescriptors(overrides))
}
