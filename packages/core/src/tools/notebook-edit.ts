import { resolve } from 'node:path'
import type { Tool, ToolContext } from '../types'
import { trackWrite } from '../session/file-history'
import {
  applyNotebookEdit,
  parseNotebook,
  stringifyNotebook,
  type NotebookEditMode,
} from './notebook-format'
import { parseWithSchema } from './parse'
import { isHardDeniedWritePath, resolveWritePath } from './write'
import { isApprovedExternalFile, isToolFileStale, wasToolFileRead } from './read-files'
import { checkFilePermission } from './file-access'
import { createWorkspaceFs, type WorkspaceFs } from './workspace-fs'
import type { TerminalBackend } from './terminal-backend'

export interface NotebookEditInput {
  path: string
  new_source: string
  cell_id?: string
  cell_type?: 'code' | 'markdown'
  edit_mode?: NotebookEditMode
}

const inputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['path', 'new_source'],
  properties: {
    path: { type: 'string', minLength: 1 },
    new_source: { type: 'string' },
    cell_id: { type: 'string', minLength: 1 },
    cell_type: { type: 'string', enum: ['code', 'markdown'] },
    edit_mode: { type: 'string', enum: ['replace', 'insert', 'delete'] },
  },
}

export function createNotebookEditTool(
  backend?: TerminalBackend,
): Tool<NotebookEditInput, string> {
  return {
    name: 'NotebookEdit',
    description:
      'Edit a Jupyter .ipynb notebook. path is resolved relative to the turn cwd. Requires a prior successful Read of that path. edit_mode is replace (default), insert, or delete. replace updates the cell with cell_id or the last cell. insert adds a cell after cell_id or at the start. delete removes cell_id. Refuses protected paths.',
    inputSchema,
    parse(input: unknown) {
      return parseWithSchema<NotebookEditInput>(inputSchema, input)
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
      return checkFilePermission([input.path], ctx, backend, { behavior: 'ask', message: 'Edit this notebook?', saveAs: 'session' })
    },
    async execute(input: NotebookEditInput, ctx: ToolContext) {
      if (ctx.signal.aborted) throw abortError()
      if (isHardDeniedWritePath(resolveWritePath(ctx.turn.cwd, input.path))) {
        return `NotebookEdit failed: write denied to protected path: ${input.path}`
      }
      const fs = createWorkspaceFs({
        cwd: ctx.turn.cwd,
        exec: backend,
        signal: ctx.signal,
        ...(ctx.externalFiles ? { externalFiles: ctx.externalFiles } : {}),
      })
      let resolved: string
      try {
        resolved = fs.resolvePath(input.path)
      } catch (error) {
        return `NotebookEdit failed: ${errorMessage(error)}`
      }
      const candidate = resolve(ctx.turn.cwd, input.path)
      if (!wasToolFileRead(ctx, resolved, candidate)) {
        return `NotebookEdit failed: path must be Read first: ${input.path}`
      }

      const read = await readNotebookText(resolved, ctx, fs, backend)
      if (!read.ok) return `NotebookEdit failed: ${read.message}`

      const parsed = parseNotebook(read.text)
      if (!parsed.ok) return `NotebookEdit failed: ${parsed.message}`

      const mode = input.edit_mode ?? 'replace'
      const edited = applyNotebookEdit(parsed.value, {
        ...(input.cell_id !== undefined ? { cell_id: input.cell_id } : {}),
        new_source: input.new_source,
        ...(input.cell_type !== undefined ? { cell_type: input.cell_type } : {}),
        edit_mode: mode,
      })
      if (!edited.ok) return `NotebookEdit failed: ${edited.message}`

      try {
        const external = isApprovedExternalFile(ctx, resolved)
        if (external && isToolFileStale(ctx, resolved, candidate)) {
          return 'NotebookEdit failed: file changed since last Read'
        }
        const text = stringifyNotebook(parsed.value)
        await trackWrite(external ? undefined : ctx.fileHistory, resolved, text, async () => {
          const written = await writeNotebookText(resolved, text, ctx, fs, backend)
          if (!written.ok) throw new Error(written.message)
        })
      } catch (error) {
        if (isAbortError(error) || ctx.signal.aborted) throw abortError()
        return `NotebookEdit failed: ${errorMessage(error)}`
      }
      return statusLine(mode, input.path)
    },
  }
}

export const notebookEditTool: Tool<NotebookEditInput, string> = createNotebookEditTool()

function statusLine(mode: NotebookEditMode, path: string): string {
  if (mode === 'insert') return `Inserted cell in ${path}`
  if (mode === 'delete') return `Deleted cell in ${path}`
  return `Replaced cell in ${path}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' })
}

const NOTEBOOK_TIMEOUT_MS = 30_000

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function isDockerNotebook(backend?: TerminalBackend): boolean {
  return backend?.kind === 'docker'
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

async function readNotebookText(
  resolved: string,
  ctx: ToolContext,
  fs: WorkspaceFs,
  backend?: TerminalBackend,
): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  if (!isDockerNotebook(backend) || backend === undefined) {
    try {
      return { ok: true, text: await fs.readFile(resolved) }
    } catch (error) {
      return { ok: false, message: errorMessage(error) }
    }
  }
  try {
    const result = await backend.exec({
      command: `cat ${shQuote(resolved)}`,
      cwd: ctx.turn.cwd,
      timeoutMs: NOTEBOOK_TIMEOUT_MS,
      signal: ctx.signal,
    })
    if (ctx.signal.aborted) throw abortError()
    if (result.exitCode !== 0) {
      const err = (result.stderr || result.stdout || 'docker cat failed').trim()
      return { ok: false, message: err }
    }
    return { ok: true, text: result.stdout }
  } catch (error) {
    if (isAbortError(error) || ctx.signal.aborted) throw abortError()
    return { ok: false, message: errorMessage(error) }
  }
}

async function writeNotebookText(
  resolved: string,
  text: string,
  ctx: ToolContext,
  fs: WorkspaceFs,
  backend?: TerminalBackend,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!isDockerNotebook(backend) || backend === undefined) {
    try {
      const expectedMtimeMs = isApprovedExternalFile(ctx, resolved) ? ctx.turn.readFileMtimes?.get(resolved) : undefined
      await fs.writeFile(resolved, text, expectedMtimeMs === undefined ? undefined : { expectedMtimeMs })
      return { ok: true }
    } catch (error) {
      return { ok: false, message: errorMessage(error) }
    }
  }
  try {
    const result = await backend.exec({
      command: `tee ${shQuote(resolved)}`,
      cwd: ctx.turn.cwd,
      timeoutMs: NOTEBOOK_TIMEOUT_MS,
      signal: ctx.signal,
      stdin: text,
    })
    if (ctx.signal.aborted) throw abortError()
    if (result.exitCode !== 0) {
      const err = (result.stderr || result.stdout || 'docker tee failed').trim()
      return { ok: false, message: err }
    }
    return { ok: true }
  } catch (error) {
    if (isAbortError(error) || ctx.signal.aborted) throw abortError()
    return { ok: false, message: errorMessage(error) }
  }
}
