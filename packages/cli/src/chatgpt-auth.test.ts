import { afterEach, expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatGptPlanAuth } from './chatgpt-auth'

const now = 1_800_000_000_000
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const issuer = 'https://auth.openai.com'
const redirect = 'http://127.0.0.1:34567/auth/callback'
const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function fakeConnection(opts: { grant?: string; wrongNonce?: boolean; refreshError?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'raven-chatgpt-test-'))
  homes.push(home)
  const requests: Array<{ path: string; body: URLSearchParams }> = []
  let nonce = ''
  let time = now
  const authorize = async (urlFor: (redirectUri: string) => URL) => {
    const url = urlFor(redirect)
    nonce = url.searchParams.get('nonce') ?? ''
    const callback = new URL(redirect)
    callback.searchParams.set('code', 'one-time-code')
    callback.searchParams.set('state', url.searchParams.get('state') ?? '')
    callback.searchParams.set('client_id', 'oaiapp_test')
    return { callback, redirectUri: redirect }
  }
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(url).pathname
    requests.push({ path, body: new URLSearchParams(String(init?.body ?? '')) })
    if (path.endsWith('/jwks.json')) return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-key' }] })
    if (path.endsWith('/openid-configuration')) return Response.json({ revocation_endpoint: `${issuer}/api/accounts/oauth/revoke` })
    if (path.endsWith('/revoke')) return new Response(null, { status: 200 })
    if (path.endsWith('/models')) return Response.json({ models: [
      { slug: 'hidden', visibility: 'hidden' }, { slug: 'gpt-6.2-sol', visibility: 'list' },
    ] })
    if (String(init?.body).includes('grant_type=refresh_token')) {
      if (opts.refreshError) return Response.json({ error: opts.refreshError }, { status: 400 })
      return Response.json({
        access_token: 'renewed-access', refresh_token: 'rotated-refresh', expires_in: 3600, token_type: 'Bearer',
      })
    }
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key' })).toString('base64url')
    const claims = Buffer.from(JSON.stringify({ iss: issuer, sub: 'user-1', aud: 'oaiapp_test', exp: time / 1000 + 3600,
      nonce: opts.wrongNonce ? 'wrong' : nonce })).toString('base64url')
    const data = `${header}.${claims}`
    return Response.json({
      id_token: `${data}.${sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')}`,
      access_token: 'first-access', refresh_token: 'first-refresh', expires_in: 3600, token_type: 'Bearer',
      scope: opts.grant ?? 'openid chatgpt.tokens.use.direct',
    })
  }) as typeof fetch
  const newClient = () => new ChatGptPlanAuth(home, { fetch: fetchImpl, now: () => time })
  return { home, requests, authorize, newClient, expire: () => { time += 3_600_000 } }
}

test('uses the issued client ID, verifies identity, discovers visible models and rotates tokens across clients', async () => {
  const conn = fakeConnection()
  const auth = conn.newClient()
  await auth.login((urlFor) => conn.authorize((redirectUri) => {
    const url = urlFor(redirectUri)
    expect(url.searchParams.get('client_id')).toBe('dynamic_agent_client')
    expect(url.searchParams.get('ext_agent_host_id')).toMatch(/^urn:uuid:/)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('scope')).toContain('chatgpt.tokens.use.direct')
    return url
  }))
  const exchange = conn.requests[0]?.body
  expect(exchange?.get('client_id')).toBe('oaiapp_test')
  expect(exchange?.get('redirect_uri')).toBe(redirect)
  expect(exchange?.get('code_verifier')).toBeTruthy()
  expect(await auth.models()).toEqual(['gpt-6.2-sol'])
  const path = join(conn.home, 'chatgpt', 'connection.json')
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
  conn.expire()
  expect(await Promise.all([auth.accessToken(), conn.newClient().accessToken()])).toEqual(['renewed-access', 'renewed-access'])
  const refresh = conn.requests.filter(({ body }) => body.get('grant_type') === 'refresh_token')
  expect(refresh).toHaveLength(1)
  expect(refresh[0]?.body.get('refresh_token')).toBe('first-refresh')
  expect(readFileSync(path, 'utf8')).toContain('rotated-refresh')
  await auth.logout()
  expect(conn.requests.at(-1)?.body.get('token')).toBe('rotated-refresh')
  expect(auth.connected()).toBe(false)
  await expect(auth.accessToken()).rejects.toThrow('raven auth login chatgpt')
  await auth.login((urlFor) => conn.authorize((redirectUri) => {
    const url = urlFor(redirectUri)
    expect(url.searchParams.get('client_id')).toBe('oaiapp_test')
    expect(url.searchParams.has('id_token_hint')).toBe(false)
    return url
  }))
})

test('rejects an invalid callback before exchanging or saving credentials', async () => {
  const conn = fakeConnection()
  const auth = conn.newClient()
  await expect(auth.login(async (urlFor) => {
    const result = await conn.authorize(urlFor)
    result.callback.searchParams.set('state', 'other-attempt')
    return result
  })).rejects.toThrow('state')
  expect(conn.requests).toHaveLength(0)
  expect(auth.connected()).toBe(false)
})

test.each([
  [{ grant: 'openid' }, 'permission'],
  [{ wrongNonce: true }, 'identity'],
] as const)('rejects unverified identities and missing plan consent', async (options, message) => {
  const conn = fakeConnection(options)
  const auth = conn.newClient()
  await expect(auth.login(conn.authorize)).rejects.toThrow(message)
  expect(auth.connected()).toBe(false)
})

test('explicit reauthorization after declined plan consent requests consent again', async () => {
  const conn = fakeConnection({ grant: 'openid' })
  const auth = conn.newClient()
  await expect(auth.login(conn.authorize)).rejects.toThrow('permission')
  await expect(auth.login((urlFor) => conn.authorize((redirectUri) => {
    const url = urlFor(redirectUri)
    expect(url.searchParams.get('client_id')).toBe('oaiapp_test')
    expect(url.searchParams.get('prompt')).toBe('consent')
    return url
  }))).rejects.toThrow('permission')
})

test('forgets terminally rejected tokens and preserves the issued registration', async () => {
  const conn = fakeConnection({ refreshError: 'invalid_grant' })
  const auth = conn.newClient()
  await auth.login(conn.authorize)
  conn.expire()
  await expect(auth.accessToken()).rejects.toThrow('raven auth login chatgpt')
  expect(auth.connected()).toBe(false)
  const stored = readFileSync(join(conn.home, 'chatgpt', 'connection.json'), 'utf8')
  expect(stored).toContain('oaiapp_test')
  expect(stored).not.toContain('first-refresh')
})
