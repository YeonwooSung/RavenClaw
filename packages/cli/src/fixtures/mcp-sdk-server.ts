import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  InitializeRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

/** Built with the official SDK. argv[2]: `silent` never answers initialize, `silent-list` never answers tools/list. */
const mode = process.argv[2]
const never = () => new Promise<never>(() => undefined)
const noInput = { type: 'object' as const }

const server = new Server({ name: 'sdk', version: '0.0.0' }, { capabilities: { tools: {} } })
if (mode === 'silent') server.setRequestHandler(InitializeRequestSchema, never)

let initialized = false
server.oninitialized = () => {
  initialized = true
}

server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (mode === 'silent-list') return never()
  if (!initialized) throw new Error('tools/list before notifications/initialized')
  return {
    tools: [
      {
        name: 'sdk_echo',
        description: 'Echo text',
        inputSchema: {
          type: 'object' as const,
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
      },
      { name: 'sdk_pid', description: 'Process id', inputSchema: noInput },
      { name: 'sdk_hang', description: 'Never answers', inputSchema: noInput },
      { name: 'sdk_ping', description: 'Pings the client', inputSchema: noInput },
      { name: 'sdk_crash', description: 'Ends the process', inputSchema: noInput },
    ],
  }
})

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === 'sdk_hang') return never()
  if (request.params.name === 'sdk_crash') {
    console.error('crashed on purpose')
    process.exit(7)
  }
  if (request.params.name === 'sdk_ping') {
    return { content: [{ type: 'text', text: `pong ${JSON.stringify(await server.ping())}` }] }
  }
  const text =
    request.params.name === 'sdk_pid' ? String(process.pid) : String(request.params.arguments?.text)
  return { content: [{ type: 'text', text }] }
})

await server.connect(new StdioServerTransport())
