import { createServer } from 'node:http'
import { ensureHomeDir } from '@ravenclaw/core'
import { ChatGptPlanAuth, type ChatGptAuthorize } from './chatgpt-auth'
import { browserArgv } from './play'

const USAGE_URL = 'https://chatgpt.com/settings/usage'

export async function runChatGptAuthCommand(prompt?: string): Promise<number> {
  const [action, account, extra] = (prompt ?? '').split(/\s+/)
  if (account !== 'chatgpt' || extra !== undefined || !['login', 'logout', 'status', 'models'].includes(action ?? '')) {
    process.stderr.write('usage: raven auth <login|logout|status|models> chatgpt\n')
    return 2
  }
  try {
    const auth = new ChatGptPlanAuth(await ensureHomeDir())
    switch (action) {
      case 'login':
        await auth.login(browserAuthorize)
        process.stdout.write('ChatGPT plan connected. Use `raven --provider chatgpt_plan`.\n')
        break
      case 'logout':
        await auth.logout()
        process.stdout.write('ChatGPT plan disconnected.\n')
        break
      case 'status':
        process.stdout.write(`ChatGPT plan ${auth.connected() ? 'connected' : 'disconnected'}. Manage usage at ${USAGE_URL}\n`)
        break
      case 'models': {
        const models = await auth.models()
        process.stdout.write(models.length ? `${models.join('\n')}\n` : 'No models are available for this ChatGPT connection.\n')
        break
      }
    }
    return 0
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'ChatGPT connection failed.'}\n`)
    return 1
  }
}

const browserAuthorize: ChatGptAuthorize = async (urlFor) => {
  let state: string | null = null
  let accept!: (callback: URL) => void
  const callback = new Promise<URL>((resolve) => { accept = resolve })
  const server = createServer((req, res) => {
    const url = new URL(`http://127.0.0.1${req.url?.startsWith('/') ? req.url : '/'}`)
    if (req.method !== 'GET' || url.pathname !== '/auth/callback') {
      res.writeHead(404).end()
      return
    }
    const valid = state !== null && url.searchParams.get('state') === state
    res.writeHead(valid ? 200 : 400, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      Connection: 'close',
    }).end(valid ? 'Return to RavenClaw to finish signing in.' : 'This sign-in attempt is invalid.')
    if (valid) {
      state = null
      accept(url)
    }
  })
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Could not start the ChatGPT sign-in callback.')
    const redirectUri = `http://127.0.0.1:${address.port}/auth/callback`
    const url = urlFor(redirectUri)
    state = url.searchParams.get('state')
    const expiry = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('ChatGPT sign-in timed out.')), 180_000)
    })
    void openBrowser(url)
    return { callback: await Promise.race([callback, expiry]), redirectUri }
  } finally {
    clearTimeout(timeout)
    server.close()
  }
}

async function openBrowser(url: URL): Promise<void> {
  const argv = process.platform === 'win32' ? undefined : browserArgv(process.platform, url.href)
  if (argv) {
    try {
      const opener = Bun.spawn(argv, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
      if (await opener.exited === 0) return
    } catch {
      // The terminal can present the URL when the OS opener is unavailable.
    }
  }
  const fallback = new URL(url)
  fallback.searchParams.delete('id_token_hint')
  process.stderr.write(`Open this URL to continue with ChatGPT:\n${fallback.href}\n`)
}
