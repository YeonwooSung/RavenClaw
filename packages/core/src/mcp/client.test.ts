import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { createMcpToolBridge, createStdioMcpTransport } from './client'
import { MCP_CLIENT_INFO, MCP_PROTOCOL_VERSION, McpRpcError, type McpTransport } from './types'

type Handler = (params: unknown) => unknown | Promise<unknown>

function fakeTransport(
  handlers: Record<string, Handler>,
): McpTransport & { calls: Array<{ method: string; params?: unknown }>; closed: boolean } {
  const calls: Array<{ method: string; params?: unknown }> = []
  const transport: McpTransport & {
    calls: Array<{ method: string; params?: unknown }>
    closed: boolean
  } = {
    calls,
    closed: false,
    async request(method, params) {
      calls.push(params === undefined ? { method } : { method, params })
      const handler = handlers[method]
      if (!handler) throw new Error(`unexpected MCP method: ${method}`)
      return handler(params)
    },
    async close() {
      transport.closed = true
    },
  }
  return transport
}

function defaultHandlers(over: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    initialize: () => ({
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: 'fake', version: '1.0.0' },
    }),
    'tools/list': () => ({ tools: [] }),
    'tools/call': () => ({ content: [{ type: 'text', text: 'ok' }] }),
    ...over,
  }
}

/** Fails instead of hanging: `expect(promise).rejects` blocks Bun while the promise is pending. */
function within<T>(work: Promise<T>, ms = 1_000): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('still pending')), ms)
    }),
  ])
}

describe('createMcpToolBridge', () => {
  test('listTools requests tools/list after initialize and returns descriptors', async () => {
    const transport = fakeTransport(
      defaultHandlers({
        'tools/list': () => ({
          tools: [
            {
              name: 'search_docs',
              description: 'Search docs',
              inputSchema: {
                type: 'object',
                properties: { q: { type: 'string' } },
                required: ['q'],
              },
            },
            { name: 'ping' },
          ],
        }),
      }),
    )
    const bridge = createMcpToolBridge(transport)

    const tools = await bridge.listTools()

    expect(transport.calls.map((call) => call.method)).toEqual(['initialize', 'tools/list'])
    expect(transport.calls[0]?.params).toEqual({
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { elicitation: {} },
      clientInfo: MCP_CLIENT_INFO,
    })
    expect(tools).toEqual([
      {
        name: 'search_docs',
        description: 'Search docs',
        inputSchema: {
          type: 'object',
          properties: { q: { type: 'string' } },
          required: ['q'],
        },
      },
      {
        name: 'ping',
        description: '',
        inputSchema: { type: 'object' },
      },
    ])
  })

  test('listTools follows nextCursor until the catalog is complete', async () => {
    const pages = [
      {
        tools: [{ name: 'alpha', description: 'A', inputSchema: { type: 'object' } }],
        nextCursor: 'page-2',
      },
      {
        tools: [{ name: 'beta', description: 'B', inputSchema: { type: 'object' } }],
      },
    ]
    const transport = fakeTransport(
      defaultHandlers({
        'tools/list': (params) => {
          const cursor =
            params && typeof params === 'object' && 'cursor' in params
              ? (params as { cursor?: unknown }).cursor
              : undefined
          if (cursor === 'page-2') return pages[1]
          return pages[0]
        },
      }),
    )
    const bridge = createMcpToolBridge(transport)

    const tools = await bridge.listTools()

    expect(tools.map((tool) => tool.name)).toEqual(['alpha', 'beta'])
    const listCalls = transport.calls.filter((call) => call.method === 'tools/list')
    expect(listCalls).toHaveLength(2)
    expect(listCalls[1]?.params).toEqual({ cursor: 'page-2' })
  })

  test('callTool sends tools/call with name and arguments', async () => {
    const transport = fakeTransport(
      defaultHandlers({
        'tools/call': (params) => ({
          content: [{ type: 'text', text: `echo:${JSON.stringify(params)}` }],
        }),
      }),
    )
    const bridge = createMcpToolBridge(transport)

    const result = await bridge.callTool('search_docs', { q: 'mcp' })

    expect(transport.calls.map((call) => call.method)).toEqual(['initialize', 'tools/call'])
    expect(transport.calls[1]?.params).toEqual({
      name: 'search_docs',
      arguments: { q: 'mcp' },
    })
    expect(result).toEqual({
      content: [{ type: 'text', text: 'echo:{"name":"search_docs","arguments":{"q":"mcp"}}' }],
    })
  })

  test('initialize is sent only once across listTools and callTool', async () => {
    const transport = fakeTransport(defaultHandlers())
    const bridge = createMcpToolBridge(transport)

    await bridge.listTools()
    await bridge.callTool('ping', {})

    expect(transport.calls.filter((call) => call.method === 'initialize')).toHaveLength(1)
  })

  test('close closes the transport and later calls fail', async () => {
    const transport = fakeTransport(defaultHandlers())
    const bridge = createMcpToolBridge(transport)

    await bridge.close()
    expect(transport.closed).toBe(true)
    await expect(bridge.listTools()).rejects.toThrow(/closed/i)
    await expect(bridge.callTool('ping', {})).rejects.toThrow(/closed/i)
  })

  test('listTools skips entries without a string name', async () => {
    const transport = fakeTransport(
      defaultHandlers({
        'tools/list': () => ({
          tools: [{ description: 'no name' }, { name: 12 }, { name: 'ok', description: 'kept' }],
        }),
      }),
    )
    const bridge = createMcpToolBridge(transport)
    const tools = await bridge.listTools()
    expect(tools.map((tool) => tool.name)).toEqual(['ok'])
  })

  test('initialize, the initialized notification and tools/list each time out', async () => {
    const never = () => new Promise<never>(() => undefined)
    const opts = { initializeTimeoutMs: 20, listToolsTimeoutMs: 20 }
    let pages = 0
    const cases: Array<[McpTransport, RegExp]> = [
      [fakeTransport(defaultHandlers({ initialize: never })), /initialize timed out after 20 ms/],
      [{ ...fakeTransport(defaultHandlers()), notify: never }, /initialize timed out after 20 ms/],
      [fakeTransport(defaultHandlers({ 'tools/list': never })), /tools\/list timed out after 20 ms/],
      [
        // All pages count against one tools/list limit.
        fakeTransport(
          defaultHandlers({
            'tools/list': async () => {
              await new Promise((resolve) => setTimeout(resolve, 2))
              return ++pages < 200 ? { tools: [], nextCursor: 'more' } : { tools: [] }
            },
          }),
        ),
        /tools\/list timed out after 20 ms/,
      ],
    ]
    for (const [transport, message] of cases) {
      await expect(within(createMcpToolBridge(transport, opts).listTools())).rejects.toThrow(message)
    }
  })

  test('listResources is empty only for a server that does not offer resources', async () => {
    const rpcError = (code: number, message: string) => () => {
      throw new McpRpcError(message, code)
    }
    const offering = () => ({ capabilities: { resources: {} } })
    const cases: Array<[Record<string, Handler>, unknown[] | RegExp]> = [
      [{ 'resources/list': rpcError(-32601, 'Method not found') }, []],
      [{ 'resources/list': rpcError(-32603, 'no such method') }, []],
      [{ initialize: offering, 'resources/list': rpcError(-32603, 'db down') }, /db down/],
      [
        {
          'resources/list': () => {
            throw new Error('MCP server "x" exited')
          },
        },
        /MCP server "x" exited/,
      ],
    ]
    for (const [handlers, expected] of cases) {
      const listing = within(createMcpToolBridge(fakeTransport(defaultHandlers(handlers))).listResources())
      if (expected instanceof RegExp) await expect(listing).rejects.toThrow(expected)
      else expect(await listing).toEqual(expected as never)
    }
  })

  test('resources/list times out, so that a silent server does not hide the others', async () => {
    const silent = fakeTransport(defaultHandlers({ 'resources/list': () => new Promise<never>(() => undefined) }))
    const listing = within(createMcpToolBridge(silent, { listResourcesTimeoutMs: 20 }).listResources())
    await expect(listing).rejects.toThrow('MCP resources/list timed out after 20 ms')
  })

  test('listTools rejects a malformed tools/list payload', async () => {
    const transport = fakeTransport(
      defaultHandlers({
        'tools/list': () => ({ toolz: [] }),
      }),
    )
    const bridge = createMcpToolBridge(transport)
    await expect(bridge.listTools()).rejects.toThrow(/tools\/list/i)
  })
})

function line(message: unknown): string {
  return `${JSON.stringify(message)}\n`
}

function decodeLines(raw: string): unknown[] {
  return raw.split('\n').filter((row) => row !== '').map((row) => JSON.parse(row) as unknown)
}

function mockChild() {
  const stdout = new EventEmitter()
  const writes: string[] = []
  return {
    writes,
    stdin: Object.assign(new EventEmitter(), {
      write(chunk: string | Uint8Array) {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
        return true
      },
      end() {},
    }),
    stdout,
    emit(data: string | Buffer) {
      stdout.emit('data', data)
    },
    lastRequest(): { jsonrpc: string; id: number; method: string; params?: unknown } {
      const raw = writes.join('')
      const messages = decodeLines(raw)
      const last = messages.at(-1)
      if (!last || typeof last !== 'object') throw new Error('expected JSON-RPC request')
      return last as { jsonrpc: string; id: number; method: string; params?: unknown }
    },
  }
}

describe('createStdioMcpTransport', () => {
  test('writes one JSON message per line and resolves the matching id', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    const pending = transport.request('tools/list', { note: 'a\nb\r\nc' })

    const request = child.lastRequest()
    expect(request.jsonrpc).toBe('2.0')
    expect(request.method).toBe('tools/list')
    expect(typeof request.id).toBe('number')
    expect(request.params).toEqual({ note: 'a\nb\r\nc' })
    expect(child.writes).toHaveLength(1)
    expect(child.writes[0]?.indexOf('\n')).toBe((child.writes[0]?.length ?? 0) - 1)
    expect(child.writes[0]).not.toContain('Content-Length')

    child.emit(
      line({
        jsonrpc: '2.0',
        id: request.id,
        result: { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] },
      }),
    )

    await expect(within(pending)).resolves.toEqual({
      tools: [{ name: 'ping', inputSchema: { type: 'object' } }],
    })
    expect(transport.health?.()).toBe('ready')
    await transport.close()
    expect(transport.health?.()).toBe('dead')
  })

  test('reassembles a response split across data chunks', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    const pending = transport.request('initialize', { protocolVersion: MCP_PROTOCOL_VERSION })
    const request = child.lastRequest()
    const frame = line({
      jsonrpc: '2.0',
      id: request.id,
      result: { protocolVersion: MCP_PROTOCOL_VERSION },
    })
    child.emit(frame.slice(0, 12))
    child.emit(frame.slice(12))
    await expect(within(pending)).resolves.toEqual({ protocolVersion: MCP_PROTOCOL_VERSION })
    await transport.close()
  })

  test('reads CRLF lines and multibyte characters split across chunks', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    const pending = transport.request('tools/list', {})
    const text = '한국어 🦅'
    const bytes = Buffer.from(
      `${JSON.stringify({ jsonrpc: '2.0', id: child.lastRequest().id, result: { text } })}\r\n`,
    )
    for (const byte of bytes) child.emit(Buffer.from([byte]))
    await expect(within(pending)).resolves.toEqual({ text })
    await transport.close()
  })

  test('ignores lines that are not JSON-RPC messages', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    const pending = transport.request('tools/list', {})
    const id = child.lastRequest().id
    child.emit(`starting server...\n\n{"half":\n42\nnull\n${line({ jsonrpc: '2.0', id, result: { ok: 1 } })}`)
    await expect(within(pending)).resolves.toEqual({ ok: 1 })
    await transport.close()
  })

  test('reads several messages from one chunk and from one batch', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    const calls = [1, 2, 3].map((n) => transport.request('tools/call', { n }))
    const [a, b, c] = decodeLines(child.writes.join('')).map((row) => (row as { id: number }).id)
    child.emit(
      line({ jsonrpc: '2.0', id: a, result: 'a' }) +
        line([
          { jsonrpc: '2.0', id: b, result: 'b' },
          { jsonrpc: '2.0', id: c, result: 'c' },
        ]),
    )
    await expect(within(Promise.all(calls))).resolves.toEqual(['a', 'b', 'c'])
    await transport.close()
  })

  test('sends notifications/initialized after the initialize response and before other requests', async () => {
    const child = mockChild()
    const bridge = createMcpToolBridge(createStdioMcpTransport(child))
    const listing = bridge.listTools()
    expect(decodeLines(child.writes.join(''))).toHaveLength(1)
    child.emit(line({ jsonrpc: '2.0', id: child.lastRequest().id, result: {} }))
    await waitFor(() => child.lastRequest().method === 'tools/list')
    const sent = decodeLines(child.writes.join('')) as Array<{ method: string; id?: number }>
    expect(sent.map((row) => row.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
    ])
    expect(sent[1]).not.toHaveProperty('id')
    child.emit(line({ jsonrpc: '2.0', id: child.lastRequest().id, result: { tools: [] } }))
    await expect(within(listing)).resolves.toEqual([])
    await bridge.close()
  })

  test('fail rejects pending and later requests with the given error', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    const pending = transport.request('tools/call', {})
    transport.fail(new Error('MCP server "x" exited'))
    await expect(within(pending)).rejects.toThrow('MCP server "x" exited')
    await expect(within(transport.request('tools/call', {}))).rejects.toThrow('MCP server "x" exited')
    expect(transport.health?.()).toBe('dead')
    expect(child.writes).toHaveLength(1)
    await transport.close()
  })

  test('a broken stdin rejects requests instead of throwing', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    const pending = transport.request('tools/call', {})
    child.stdin.emit('error', new Error('write EPIPE'))
    await expect(within(pending)).rejects.toThrow(/EPIPE/)
    child.stdin.emit('error', new Error('write EPIPE'))

    const other = mockChild()
    other.stdin.write = () => {
      throw new Error('write EPIPE')
    }
    await expect(within(createStdioMcpTransport(other).request('tools/call', {}))).rejects.toThrow(/EPIPE/)
  })

  test('rejects JSON-RPC error responses', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    const pending = transport.request('tools/call', { name: 'missing', arguments: {} })
    const request = child.lastRequest()
    child.emit(
      line({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32601, message: 'Method not found' },
      }),
    )
    await expect(within(pending)).rejects.toThrow(/Method not found/)
    await transport.close()
  })

  test('matches concurrent responses by id, not arrival order', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    const first = transport.request('tools/call', { name: 'one', arguments: {} })
    const firstId = child.lastRequest().id
    const second = transport.request('tools/call', { name: 'two', arguments: {} })
    const secondId = child.lastRequest().id

    child.emit(line({ jsonrpc: '2.0', id: secondId, result: { ok: 2 } }))
    child.emit(line({ jsonrpc: '2.0', id: firstId, result: { ok: 1 } }))

    await expect(within(first)).resolves.toEqual({ ok: 1 })
    await expect(within(second)).resolves.toEqual({ ok: 2 })
    await transport.close()
  })

  test('abort mid-flight rejects with AbortError and does not hang', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    const ac = new AbortController()
    const pending = transport.request('tools/call', { name: 'slow', arguments: {} }, { signal: ac.signal })
    ac.abort()
    await expect(within(pending)).rejects.toMatchObject({ name: 'AbortError' })
    await transport.close()
  })

  test('already-aborted signal rejects immediately', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    const ac = new AbortController()
    ac.abort()
    await expect(
      transport.request('tools/call', { name: 'slow', arguments: {} }, { signal: ac.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    await transport.close()
  })

  test('elicitation/create form accept writes a JSON-RPC result', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    createMcpToolBridge(transport, {
      elicit: async () => ({ action: 'accept', content: { ok: true } }),
    })
    child.emit(
      line({
        jsonrpc: '2.0',
        id: 99,
        method: 'elicitation/create',
        params: {
          message: 'Continue?',
          requestedSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
          },
        },
      }),
    )
    const reply = await waitForReply(child, 99)
    expect(reply).toEqual({
      jsonrpc: '2.0',
      id: 99,
      result: { action: 'accept', content: { ok: true } },
    })
    await transport.close()
  })

  test('answers ping with an empty result, for number and string ids', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    createMcpToolBridge(transport)
    child.emit(line({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' }))
    child.emit(line({ jsonrpc: '2.0', id: 0, method: 'ping' }))
    child.emit(line({ jsonrpc: '2.0', id: 5, method: 'sampling/createMessage' }))
    expect(await waitForReply(child, 'ping-1')).toEqual({ jsonrpc: '2.0', id: 'ping-1', result: {} })
    expect(await waitForReply(child, 0)).toEqual({ jsonrpc: '2.0', id: 0, result: {} })
    expect(await waitForReply(child, 5)).toMatchObject({ error: { code: -32601 } })
    await transport.close()
  })

  test('a line over the limit fails the transport, a long line under it does not', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child, { maxLineBytes: 1_000 })
    const small = transport.request('tools/call', {})
    const frame = line({ jsonrpc: '2.0', id: child.lastRequest().id, result: 'x'.repeat(900) })
    child.emit(frame.slice(0, 500))
    child.emit(frame.slice(500))
    await expect(within(small)).resolves.toBe('x'.repeat(900))

    const pending = transport.request('tools/call', {})
    child.emit('y'.repeat(600))
    expect(transport.health?.()).toBe('ready')
    child.emit('y'.repeat(600))
    await expect(within(pending)).rejects.toThrow('MCP server sent a line over 1000 bytes')
    expect(transport.health?.()).toBe('dead')
  })

  test('elicitation/create without a host cancels', async () => {
    const child = mockChild()
    const transport = createStdioMcpTransport(child)
    createMcpToolBridge(transport)
    child.emit(
      line({
        jsonrpc: '2.0',
        id: 'e1',
        method: 'elicitation/create',
        params: {
          requestedSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
          },
        },
      }),
    )
    const reply = await waitForReply(child, 'e1')
    expect(reply).toEqual({ jsonrpc: '2.0', id: 'e1', result: { action: 'cancel' } })
    await transport.close()
  })
})

async function waitFor(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 500
  while (!done()) {
    if (Date.now() > deadline) throw new Error('condition not met')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

async function waitForReply(
  child: ReturnType<typeof mockChild>,
  id: number | string,
): Promise<unknown> {
  const deadline = Date.now() + 500
  while (Date.now() < deadline) {
    const reply = decodeLines(child.writes.join('')).find(
      (message) =>
        message !== null &&
        typeof message === 'object' &&
        'id' in message &&
        (message as { id?: unknown }).id === id &&
        ('result' in message || 'error' in message),
    )
    if (reply) return reply
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`no JSON-RPC reply for ${id}`)
}
