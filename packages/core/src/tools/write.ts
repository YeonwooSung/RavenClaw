import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { Tool, ToolContext } from '../types'
import { trackWrite } from '../session/file-history'
import { parseWithSchema } from './parse'
import { appendLintBlock, lintWrittenFile } from './lint'
import { isApprovedExternalFile, isToolFileStale, markToolFileRead, wasToolFileRead } from './read-files'
import { checkFilePermission } from './file-access'
import { isHardDeniedWritePath } from './protected-path'
import type { TerminalBackend } from './terminal-backend'
import { createWorkspaceFs } from './workspace-fs'

export { isHardDeniedWritePath } from './protected-path'

export interface WriteInput {
  path: string
  content: string
}

const inputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['path', 'content'],
  properties: {
    path: { type: 'string', minLength: 1 },
    content: { type: 'string' },
  },
}

export function createWriteTool(backend?: TerminalBackend): Tool<WriteInput, string> {
  return {
    name: 'Write',
    description:
      'Create or overwrite a utf-8 file (destructive). path is resolved relative to the turn cwd. Parent directories are created as needed. Overwriting an existing file requires a prior Read of that path on this turn and fails if the file changed since last Read. New files do not require Read. Refuses protected paths such as ~/.ssh/id_*, state.db, and /etc/shadow. .env writes are not hard-denied.',
    inputSchema,
    parse(input: unknown) {
      return parseWithSchema<WriteInput>(inputSchema, input)
    },
    isConcurrencySafe() {
      return false
    },
    isReadOnly() {
      return false
    },
    interruptBehavior() {
      return 'block'
    },
    async checkPermissions(input, ctx) {
      return checkFilePermission([input.path], ctx, backend, { behavior: 'ask', message: 'Write this file?', saveAs: 'session' })
    },
    async execute(input: WriteInput, ctx: ToolContext) {
      if (ctx.signal.aborted) throw abortError()
      if (isHardDeniedWritePath(resolveWritePath(ctx.turn.cwd, input.path))) {
        return `Write failed: write denied to protected path: ${input.path}`
      }
      const fs = createWorkspaceFs({
        cwd: ctx.turn.cwd,
        exec: backend,
        signal: ctx.signal,
        ...(ctx.externalFiles ? { externalFiles: ctx.externalFiles } : {}),
      })
      const candidate = resolve(ctx.turn.cwd, input.path)
      let exists: boolean
      let resolved: string
      try {
        resolved = fs.resolvePath(input.path)
        exists = (await fs.stat(resolved)).isFile
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error
        const message = error instanceof Error ? error.message : String(error)
        return `Write failed: ${message}`
      }
      if (exists) {
        if (!wasToolFileRead(ctx, resolved, candidate)) {
          return `Write failed: path must be Read first: ${input.path}`
        }
        if (isToolFileStale(ctx, resolved, candidate)) {
          return `Write failed: file changed since last Read`
        }
      }

      try {
        const external = isApprovedExternalFile(ctx, resolved)
        await fs.mkdirParent(resolved)
        const expectedMtimeMs = external && exists ? ctx.turn.readFileMtimes?.get(resolved) : undefined
        await trackWrite(external ? undefined : ctx.fileHistory, resolved, input.content, () =>
          fs.writeFile(resolved, input.content, {
            createOnly: !exists,
            ...(expectedMtimeMs === undefined ? {} : { expectedMtimeMs }),
          }))
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error
        const message = error instanceof Error ? error.message : String(error)
        return `Write failed: ${message}`
      }
      markToolFileRead(ctx, resolved)
      const message = `Wrote ${input.path}`
      return isApprovedExternalFile(ctx, resolved) ? message : appendLintBlock(message, [lintWrittenFile(resolved, ctx.turn.cwd)])
    },
  }
}

export const writeTool: Tool<WriteInput, string> = createWriteTool()

export function resolveWritePath(cwd: string, inputPath: string): string {
  const candidate = resolve(cwd, inputPath)
  try {
    return realpathSync(candidate)
  } catch {
    const parent = dirname(candidate)
    try {
      return join(realpathSync(parent), basename(candidate))
    } catch {
      return candidate
    }
  }
}

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' })
}
