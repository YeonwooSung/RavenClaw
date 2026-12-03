import { Database } from 'bun:sqlite'
import { createPublicKey, randomUUID, verify } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPkcePair } from '@ravenclaw/core'

const ISSUER = 'https://auth.openai.com'
const RESOURCE = 'https://api.openai.com/v1'
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`
const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
const DYNAMIC_CLIENT = 'dynamic_agent_client'
const CONNECT_HINT = 'Run `raven auth login chatgpt` to connect your ChatGPT plan.'
const TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused',
])

class TerminalOAuthError extends Error {}

interface Tokens {
  accessToken: string
  refreshToken: string
  scopes: string[]
  expiresAt: number
}

interface Connection extends Tokens {
  subject: string
  idToken: string
}

interface Profile {
  hostId: string
  clientId?: string
  subject?: string
  needsConsent?: true
  connection?: Connection
}

export type ChatGptAuthorize = (urlFor: (redirectUri: string) => URL) => Promise<{
  callback: URL
  redirectUri: string
}>

export class ChatGptPlanAuth {
  private readonly dir: string
  private readonly path: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number

  constructor(home: string, opts: { fetch?: typeof fetch; now?: () => number } = {}) {
    this.dir = join(home, 'chatgpt')
    this.path = join(this.dir, 'connection.json')
    this.fetchImpl = opts.fetch ?? fetch
    this.now = opts.now ?? Date.now
  }

  connected(): boolean {
    return this.read()?.connection !== undefined
  }

  async login(authorize: ChatGptAuthorize): Promise<void> {
    await this.withProfileLock(async () => {
      const profile = this.read() ?? { hostId: `urn:uuid:${randomUUID()}` }
      this.write(profile)
      const state = randomUUID()
      const nonce = randomUUID()
      const pkce = createPkcePair()
      const { callback, redirectUri } = await authorize((uri) => {
        const url = new URL(`${ISSUER}/api/accounts/authorize`)
        url.search = new URLSearchParams({
          client_id: profile.clientId ?? DYNAMIC_CLIENT,
          ext_agent_host_id: profile.hostId,
          response_type: 'code',
          redirect_uri: uri,
          scope: `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`,
          resource: RESOURCE,
          state,
          nonce,
          code_challenge_method: 'S256',
          code_challenge: pkce.challenge,
        }).toString()
        if (!profile.clientId) url.searchParams.set('agent_name_hint', 'RavenClaw')
        if (profile.needsConsent) url.searchParams.set('prompt', 'consent')
        if (profile.connection) url.searchParams.set('id_token_hint', profile.connection.idToken)
        return url
      })
      if (callback.searchParams.get('state') !== state) throw new Error('ChatGPT sign-in state did not match.')
      if (callback.searchParams.has('error')) throw new Error('ChatGPT sign-in was declined or cancelled.')
      const code = callback.searchParams.get('code')
      const issued = callback.searchParams.get('client_id')
      const clientId = issued ?? profile.clientId
      if (!code || !clientId || clientId === DYNAMIC_CLIENT || (profile.clientId && profile.clientId !== clientId)) {
        throw new Error('ChatGPT sign-in did not return a valid registration.')
      }
      if (!profile.clientId) this.write({ ...profile, clientId })
      const raw = await this.tokenRequest({
        grant_type: 'authorization_code', client_id: clientId, code,
        redirect_uri: redirectUri, code_verifier: pkce.verifier, resource: RESOURCE,
      })
      const idToken = raw.id_token
      const subject = await this.verifyIdentity(idToken, clientId, nonce)
      const registeredSubject = profile.subject ?? profile.connection?.subject
      if (registeredSubject !== undefined && registeredSubject !== subject) {
        throw new Error('This ChatGPT registration belongs to a different account.')
      }
      const registration = { hostId: profile.hostId, clientId, subject }
      if (typeof raw.scope !== 'string' || !raw.scope.split(/\s+/).includes(PLAN_SCOPE)) {
        this.write({ ...registration, needsConsent: true })
        throw new Error('ChatGPT plan permission was not granted. Run `raven auth login chatgpt` to enable it.')
      }
      const tokens = this.parseTokens(raw)
      if (typeof idToken !== 'string') throw new Error('ChatGPT identity could not be verified.')
      this.write({ ...registration, connection: { ...tokens, subject, idToken } })
    })
  }

  accessForConnection(): (signal?: AbortSignal) => Promise<string> {
    const profile = this.read()
    if (!profile?.connection || !profile.clientId) throw new Error(CONNECT_HINT)
    const clientId = profile.clientId
    return (signal) => this.accessToken(signal, clientId)
  }

  async accessToken(signal?: AbortSignal, clientId?: string): Promise<string> {
    const profile = this.read()
    if (!profile?.connection) throw new Error(CONNECT_HINT)
    if (clientId !== undefined && profile.clientId !== clientId) throw new Error('ChatGPT account changed. Start a new RavenClaw session.')
    if (this.current(profile.connection)) return profile.connection.accessToken
    return this.withProfileLock(async () => {
      const latest = this.read()
      const connection = latest?.connection
      if (!latest?.clientId || !connection) throw new Error(CONNECT_HINT)
      if (clientId !== undefined && latest.clientId !== clientId) throw new Error('ChatGPT account changed. Start a new RavenClaw session.')
      if (this.current(connection)) return connection.accessToken
      try {
        const raw = await this.tokenRequest({
          grant_type: 'refresh_token', client_id: latest.clientId,
          refresh_token: connection.refreshToken, resource: RESOURCE,
        }, signal)
        const tokens = this.parseTokens(raw, connection)
        this.write({ ...latest, connection: { ...connection, ...tokens } })
        return tokens.accessToken
      } catch (error) {
        if (error instanceof TerminalOAuthError) {
          this.write({ hostId: latest.hostId, clientId: latest.clientId, subject: connection.subject })
        }
        throw error
      }
    }, signal)
  }

  async models(accessToken = this.accessForConnection()): Promise<string[]> {
    const token = await accessToken()
    const data = await this.json(`${RESOURCE}/models`, { headers: { Authorization: `Bearer ${token}` } },
      `Could not read ChatGPT plan models. ${CONNECT_HINT}`)
    const ids = new Set<string>()
    if (Array.isArray(data.models)) {
      for (const item of data.models) {
        if (item?.visibility === 'list' && typeof item.slug === 'string' && item.slug) ids.add(item.slug)
      }
    }
    return [...ids]
  }

  async logout(): Promise<void> {
    await this.withProfileLock(async () => {
      const profile = this.read()
      if (!profile?.connection || !profile.clientId) return
      try {
        await this.revoke(profile.clientId, profile.connection.refreshToken)
      } catch {
        throw new Error('Signed out locally. Open ChatGPT settings to revoke the connection remotely.')
      } finally {
        this.write({ hostId: profile.hostId, clientId: profile.clientId, subject: profile.connection.subject })
      }
    })
  }

  private async revoke(clientId: string, refreshToken: string): Promise<void> {
    const failure = 'ChatGPT session revocation failed.'
    const config = await this.json(`${ISSUER}/.well-known/openid-configuration`, {}, failure)
    const endpoint = typeof config.revocation_endpoint === 'string' ? new URL(config.revocation_endpoint) : undefined
    if (!endpoint || endpoint.origin !== ISSUER || endpoint.username || endpoint.password) throw new Error(failure)
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
        body: new URLSearchParams({ client_id: clientId, token: refreshToken, token_type_hint: 'refresh_token' }),
      }).catch(() => undefined)
      await response?.body?.cancel()
      if (response?.ok) return
      if (response && response.status < 500) break
      if (attempt === 0) await Bun.sleep(250)
    }
    throw new Error(failure)
  }

  private current(connection: Connection): boolean {
    if (!connection.scopes.includes(PLAN_SCOPE)) throw new Error(CONNECT_HINT)
    return connection.expiresAt > this.now() + 30_000
  }

  private parseTokens(raw: Record<string, unknown>, previous?: Tokens): Tokens {
    const scopes = typeof raw.scope === 'string' ? raw.scope.split(/\s+/).filter(Boolean) : previous?.scopes ?? []
    if (!scopes.includes(PLAN_SCOPE)) throw new Error('ChatGPT plan permission was not granted.')
    const refreshToken = raw.refresh_token ?? previous?.refreshToken
    if (typeof raw.access_token !== 'string' || !raw.access_token || typeof refreshToken !== 'string' || !refreshToken ||
        typeof raw.expires_in !== 'number' || !Number.isFinite(raw.expires_in) || raw.expires_in <= 0 ||
        (raw.token_type !== undefined && String(raw.token_type).toLowerCase() !== 'bearer')) {
      throw new Error(`ChatGPT returned invalid credentials. ${CONNECT_HINT}`)
    }
    return { accessToken: raw.access_token, refreshToken, scopes, expiresAt: this.now() + raw.expires_in * 1000 }
  }

  private async tokenRequest(body: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.json(TOKEN_URL, {
      method: 'POST', body: new URLSearchParams(body), ...(signal ? { signal } : {}),
    }, `ChatGPT authorization failed. ${CONNECT_HINT}`)
  }

  private async json(url: string, init: RequestInit, error: string): Promise<Record<string, unknown>> {
    const timeout = AbortSignal.timeout(15_000)
    try {
      const response = await this.fetchImpl(url, {
        ...init, redirect: 'error', signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      })
      const value: unknown = await response.json()
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>
        if (response.ok) return record
        if (url === TOKEN_URL && typeof record.error === 'string' && TERMINAL_REFRESH_ERRORS.has(record.error)) {
          throw new TerminalOAuthError(error)
        }
      }
    } catch (cause) {
      if (cause instanceof TerminalOAuthError) throw cause
      init.signal?.throwIfAborted()
    }
    throw new Error(error)
  }

  private async verifyIdentity(token: unknown, clientId: string, nonce: string): Promise<string> {
    const message = 'ChatGPT identity could not be verified.'
    try {
      const parts = typeof token === 'string' ? token.split('.') : []
      const [header, payload, signature] = parts
      if (parts.length !== 3 || !header || !payload || !signature) throw new Error(message)
      const jwt = JSON.parse(Buffer.from(header, 'base64url').toString())
      if (jwt.alg !== 'RS256' || typeof jwt.kid !== 'string') throw new Error(message)
      const jwks = await this.json(`${ISSUER}/.well-known/jwks.json`, {}, message)
      const key = Array.isArray(jwks.keys) ? jwks.keys.find((k) => k?.kid === jwt.kid && k.kty === 'RSA') : undefined
      if (typeof key?.n !== 'string' || typeof key.e !== 'string') throw new Error(message)
      const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: key.n, e: key.e } })
      if (!verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url'))) {
        throw new Error(message)
      }
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
      const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
      if (claims.iss !== ISSUER || !audience.includes(clientId) || claims.nonce !== nonce ||
          (audience.length > 1 && claims.azp !== clientId) || typeof claims.exp !== 'number' ||
          claims.exp <= this.now() / 1000 || typeof claims.sub !== 'string' || !claims.sub) throw new Error(message)
      return claims.sub
    } catch {
      throw new Error(message)
    }
  }

  private read(): Profile | undefined {
    let fd: number | undefined
    try {
      fd = openSync(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const info = fstatSync(fd)
      if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
        throw new Error('insecure credential file')
      }
      const profile = JSON.parse(readFileSync(fd, 'utf8')) as Profile
      if (typeof profile?.hostId === 'string') return profile
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    throw new Error('Could not read the local ChatGPT connection. The credential file must be owner-only.')
  }

  private write(profile: Profile): void {
    const temp = join(this.dir, `${randomUUID()}.tmp`)
    writeFileSync(temp, JSON.stringify(profile), { mode: 0o600, flag: 'wx' })
    try {
      renameSync(temp, this.path)
    } catch (error) {
      unlinkSync(temp)
      throw error
    }
  }

  private async withProfileLock<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const db = new Database(join(this.dir, 'profile.lock.db'))
    const deadline = Date.now() + 17_000
    try {
      db.exec('PRAGMA busy_timeout = 0')
      while (true) {
        signal?.throwIfAborted()
        try {
          db.exec('BEGIN IMMEDIATE')
          break
        } catch (error) {
          if ((error as { code?: string }).code !== 'SQLITE_BUSY') throw error
          if (Date.now() >= deadline) throw new Error('Another RavenClaw process is updating the ChatGPT connection.')
          await Bun.sleep(30)
        }
      }
      // The SQLite write lock serializes refresh-token rotation across CLI processes.
      return await action()
    } finally {
      db.close()
    }
  }
}
