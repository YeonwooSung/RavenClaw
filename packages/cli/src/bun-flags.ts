/**
 * Bun runs the `preload` of a bunfig.toml and loads the .env files in the current directory, which
 * can be any repository. These flags stop both. `bin/raven` and the root package.json repeat them.
 */
export const BUN_ISOLATION_FLAGS = ['--config=/dev/null', '--env-file=/dev/null'] as const
