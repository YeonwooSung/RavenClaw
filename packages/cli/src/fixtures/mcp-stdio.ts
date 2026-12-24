/** MCP stdio framing: one JSON message per line. */
function writeMessage(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

export function reply(id: string | number, result: unknown): void {
  writeMessage({ jsonrpc: '2.0', id, result })
}

export function replyError(id: string | number, message: string, code = -32601): void {
  writeMessage({ jsonrpc: '2.0', id, error: { code, message } })
}

export async function serveStdio(handleMessage: (message: unknown) => void): Promise<void> {
  let buffer = Buffer.alloc(0)
  for await (const chunk of process.stdin) {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)])
    for (let end = buffer.indexOf(0x0a); end >= 0; end = buffer.indexOf(0x0a)) {
      const line = buffer.subarray(0, end).toString('utf8').trim()
      buffer = buffer.subarray(end + 1)
      if (line !== '') handleMessage(JSON.parse(line))
    }
  }
}
