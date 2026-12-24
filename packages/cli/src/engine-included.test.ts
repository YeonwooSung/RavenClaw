import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createMemoryStore,
  defaultConfig,
  type ModelProfile,
  type Provider,
  type ProviderRequest,
  type ResolvedConfig,
} from '@ravenclaw/core'
import type { Entitlement } from '@ravenclaw/ads'
import {
  bootCli,
  IncludedResumeError,
  INCLUDED_RESUME_UNAVAILABLE,
  newSessionRecord,
  normalizeIncludedGatewayUrl,
  openEngine,
  providerFromConfig,
  resolveIncludedAccess,
  resumeRuntime,
} from './engine'
import { utcDay, type IncludedUsage } from './included-usage'

const TEST_DIR = mkdtempSync(join(tmpdir(), 'raven-test-cwd-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

const GATEWAY = 'https://gw.example.com/v1'
const tempDirs: string[] = []

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ravenclaw-included-'))
  tempDirs.push(dir)
  return dir
}

function profile(id = 'anthropic/claude-sonnet-4'): ModelProfile {
  return {
    id,
    contextWindow: 32_000,
    reserveOutputTokens: 3_200,
    inputUsdPerMTok: 0,
    outputUsdPerMTok: 0,
    cacheReadUsdPerMTok: 0,
    cacheWriteUsdPerMTok: 0,
    supportsThinking: false,
  }
}

function config(over: Partial<ResolvedConfig> = {}): ResolvedConfig {
  const home = over.home ?? tempHome()
  return {
    ...defaultConfig(),
    profile: profile(),
    ...over,
    home,
    included: over.included ?? { gatewayUrl: '' },
    env:
      over.env !== undefined
        ? over.env
        : { ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk-oai' },
  }
}

function includedOn(
  over: Partial<NonNullable<ResolvedConfig['included']>> = {},
): NonNullable<ResolvedConfig['included']> {
  return { gatewayUrl: GATEWAY, enabled: true, ...over }
}

function admitted(over: Partial<Entitlement> = {}): Entitlement {
  return {
    admitted: true,
    placementRequired: true,
    hasPaidCapacityPlan: false,
    ...over,
  }
}

function denied(): Entitlement {
  return {
    admitted: false,
    placementRequired: false,
    hasPaidCapacityPlan: false,
  }
}

function stubProvider(): Provider {
  return {
    id: 'stub',
    apiMode: 'openai_compat',
    profile,
    async *stream() {
      yield { type: 'stop', reason: null }
    },
  }
}

async function drainProvider(stream: AsyncIterable<{ type: string }>): Promise<void> {
  for await (const _chunk of stream) {
    // exhaust
  }
}

describe('included gateway access', () => {
  const originalToken = process.env.RAVENCLAW_INCLUDED_TOKEN

  afterEach(() => {
    if (originalToken === undefined) delete process.env.RAVENCLAW_INCLUDED_TOKEN
    else process.env.RAVENCLAW_INCLUDED_TOKEN = originalToken
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  test.each(['anthropic', 'openai_compat'] as const)(
    'empty gatewayUrl uses %s and byok funding',
    async (kind) => {
      const probed: string[] = []
      const cfg = config({ provider: kind, included: { gatewayUrl: '' } })
      const probe = async (url: string) => {
        probed.push(url)
        return admitted()
      }
      const access = await resolveIncludedAccess(cfg, { probe })
      const provider = await providerFromConfig(cfg, { probe })
      const session = newSessionRecord({
        cwd: TEST_DIR,
        model: cfg.model,
        permissionMode: cfg.permissionMode,
        funding: access.admitted ? 'included' : 'byok',
      })
      expect(provider.id).toBe(kind)
      expect(session.funding).toBe('byok')
      expect(access.admitted).toBe(false)
      expect(probed).toEqual([])
    },
  )

  test('whitespace or missing gatewayUrl stays BYOK and does not probe', async () => {
    const probed: string[] = []
    const probe = async (url: string) => {
      probed.push(url)
      return admitted()
    }
    const missing = config({ included: undefined })
    const blank = config({ included: { gatewayUrl: '   ' } })
    expect((await resolveIncludedAccess(missing, { probe })).admitted).toBe(false)
    expect((await providerFromConfig(blank, { probe })).id).toBe('anthropic')
    expect(newSessionRecord({
      cwd: TEST_DIR,
      model: blank.model,
      permissionMode: blank.permissionMode,
    }).funding).toBe('byok')
    expect(probed).toEqual([])
  })

  test('disabled + gatewayUrl stays BYOK and does not probe', async () => {
    const probed: string[] = []
    const probe = async (url: string) => {
      probed.push(url)
      return admitted()
    }
    const cfg = config({ included: { gatewayUrl: GATEWAY } })
    const access = await resolveIncludedAccess(cfg, { probe })
    expect(access.admitted).toBe(false)
    expect((await providerFromConfig(cfg, { probe })).id).toBe('anthropic')
    expect(probed).toEqual([])
  })

  test('orcarouter without its own key does not borrow OPENAI_API_KEY', async () => {
    const cfg = config({
      provider: 'orcarouter',
      env: { OPENAI_API_KEY: 'sk-oai' },
    })
    await expect(providerFromConfig(cfg)).rejects.toThrow(/ORCAROUTER_API_KEY/)
  })

  test('orcarouter sends the Orca key to the normalized base URL', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({ url, init })
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }) as typeof fetch
    try {
      const cfg = config({
        provider: 'orcarouter',
        model: 'anthropic/claude-sonnet-4.6',
        env: {
          ORCAROUTER_API_KEY: 'sk-orca-live',
          OPENAI_API_KEY: 'sk-oai',
          ORCAROUTER_BASE_URL: 'https://api.orcarouter.ai',
        },
      })
      const provider = await providerFromConfig(cfg)
      expect(provider.id).toBe('orcarouter')
      for await (const _chunk of provider.stream(
        {
          model: cfg.model,
          system: [],
          messages: [
            {
              id: 'u1',
              role: 'user',
              blocks: [{ type: 'text', text: 'hi' }],
              createdAt: 1,
            },
          ],
          tools: [],
          maxTokens: 16,
        },
        new AbortController().signal,
      )) {
        // drain
      }
      expect(calls[0]?.url).toBe('https://api.orcarouter.ai/v1/chat/completions')
      const headers = calls[0]?.init?.headers as Record<string, string>
      expect(headers.Authorization).toBe('Bearer sk-orca-live')
      expect(headers['HTTP-Referer']).toBe('https://github.com/YeonwooSung/RavenClaw')
      expect(headers['X-Title']).toBe('RavenClaw')
      const payload = JSON.parse(String(calls[0]?.init?.body)) as { model: string }
      expect(payload.model).toBe('anthropic/claude-sonnet-4.6')
    } finally {
      globalThis.fetch = original
    }
  })

  test('enabled + denied probe stays BYOK', async () => {
    const cfg = config({
      provider: 'openai_compat',
      included: includedOn(),
    })
    const probe = async () => denied()
    const access = await resolveIncludedAccess(cfg, { probe })
    expect(access.admitted).toBe(false)
    expect((await providerFromConfig(cfg, { probe })).id).toBe('openai_compat')
  })

  test('gatewayUrl + admitted true uses included-gateway and included funding', async () => {
    const cfg = config({ included: includedOn() })
    const seen: Array<{ url: string; token?: string }> = []
    const probe = async (url: string, opts?: { token?: string }) => {
      seen.push({ url, token: opts?.token })
      return admitted()
    }
    const access = await resolveIncludedAccess(cfg, { probe })
    const provider = await providerFromConfig(cfg, { access })
    const session = newSessionRecord({
      cwd: TEST_DIR,
      model: cfg.model,
      permissionMode: cfg.permissionMode,
      funding: access.admitted ? 'included' : 'byok',
    })
    expect(provider.id).toBe('included-gateway')
    expect(session.funding).toBe('included')
    expect(access.admitted).toBe(true)
    expect(seen).toEqual([{ url: 'https://gw.example.com', token: 'included' }])
  })

  test.each(['https://gw.example.com/v1', 'https://gw.example.com'] as const)(
    'normalizeIncludedGatewayUrl(%s) strips /v1 for probe and adds /v1 for chat',
    (gatewayUrl) => {
      const normalized = normalizeIncludedGatewayUrl(gatewayUrl)
      expect(normalized).toEqual({
        probeBase: 'https://gw.example.com',
        chatBase: 'https://gw.example.com/v1',
      })
    },
  )

  test.each(['https://gw.example.com/v1', 'https://gw.example.com'] as const)(
    'resolveIncludedAccess probes origin for %s without /v1/v1',
    async (gatewayUrl) => {
      const probed: string[] = []
      const access = await resolveIncludedAccess(config({ included: includedOn({ gatewayUrl }) }), {
        probe: async (url) => {
          probed.push(url)
          return admitted()
        },
      })
      expect(access.admitted).toBe(true)
      expect(probed).toEqual(['https://gw.example.com'])
      expect(probed.some((url) => url.includes('/v1/v1'))).toBe(false)
      if (access.admitted) expect(access.gatewayUrl).toBe('https://gw.example.com/v1')
    },
  )

  test.each(['https://gw.example.com/v1', 'https://gw.example.com'] as const)(
    'providerFromConfig chats to /v1/chat/completions for %s',
    async (gatewayUrl) => {
      const originalFetch = globalThis.fetch
      const sse = [
        'data: {"choices":[{"delta":{"content":"ok"}}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n')
      const urls: string[] = []
      globalThis.fetch = ((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        urls.push(url)
        return Promise.resolve(
          new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
        )
      }) as typeof fetch

      try {
        const cfg = config({ included: includedOn({ gatewayUrl }) })
        const access = await resolveIncludedAccess(cfg, { probe: async () => admitted() })
        const provider = await providerFromConfig(cfg, { access })
        expect(provider.id).toBe('included-gateway')
        await drainProvider(
          provider.stream(
            {
              model: 'openai/gpt-4o',
              system: [],
              messages: [
                {
                  id: 'u1',
                  role: 'user',
                  blocks: [{ type: 'text', text: 'hi' }],
                  createdAt: 1,
                },
              ],
              tools: [],
              maxTokens: 16,
            },
            new AbortController().signal,
          ),
        )
        expect(urls).toContain('https://gw.example.com/v1/chat/completions')
        expect(urls.some((url) => url.includes('/v1/v1'))).toBe(false)
      } finally {
        globalThis.fetch = originalFetch
      }
    },
  )

  test('gatewayUrl + admitted false falls back to BYOK and byok funding', async () => {
    const cfg = config({
      provider: 'openai_compat',
      included: includedOn(),
    })
    const probe = async () => denied()
    const access = await resolveIncludedAccess(cfg, { probe })
    const provider = await providerFromConfig(cfg, { probe })
    const session = newSessionRecord({
      cwd: TEST_DIR,
      model: cfg.model,
      permissionMode: cfg.permissionMode,
      funding: access.admitted ? 'included' : 'byok',
    })
    expect(provider.id).toBe('openai_compat')
    expect(session.funding).toBe('byok')
    expect(access.admitted).toBe(false)
  })

  test('hasPaidCapacityPlan true still uses included (capacity does not silence ads)', async () => {
    const cfg = config({ included: includedOn() })
    const probe = async () => admitted({ hasPaidCapacityPlan: true })
    const access = await resolveIncludedAccess(cfg, { probe })
    const provider = await providerFromConfig(cfg, { access })
    expect(access.admitted).toBe(true)
    expect(provider.id).toBe('included-gateway')
    expect(
      newSessionRecord({
        cwd: TEST_DIR,
        model: cfg.model,
        permissionMode: cfg.permissionMode,
        funding: 'included',
      }).funding,
    ).toBe('included')
  })

  test('token prefers RAVENCLAW_INCLUDED_TOKEN, then placeholder (never OPENAI_API_KEY)', async () => {
    const seen: Array<string | undefined> = []
    const probe = async (_url: string, opts?: { token?: string }) => {
      seen.push(opts?.token)
      return admitted()
    }

    process.env.RAVENCLAW_INCLUDED_TOKEN = 'tok-env'
    await resolveIncludedAccess(
      config({ env: { OPENAI_API_KEY: 'sk-oai' }, included: includedOn() }),
      { probe },
    )
    expect(seen.at(-1)).toBe('tok-env')

    delete process.env.RAVENCLAW_INCLUDED_TOKEN
    await resolveIncludedAccess(
      config({ env: { OPENAI_API_KEY: 'sk-oai' }, included: includedOn() }),
      { probe },
    )
    expect(seen.at(-1)).toBe('included')

    await resolveIncludedAccess(
      config({
        env: { OPENAI_API_KEY: 'sk-oai', RAVENCLAW_INCLUDED_TOKEN: 'tok-file' },
        included: includedOn(),
      }),
      { probe },
    )
    expect(seen.at(-1)).toBe('tok-file')

    await resolveIncludedAccess(config({ env: {}, included: includedOn() }), { probe })
    expect(seen.at(-1)).toBe('included')
  })

  test('placementRequired + headless stays BYOK; interactive default still admits', async () => {
    const cfg = config({ included: includedOn() })
    const headless = await resolveIncludedAccess(cfg, {
      probe: async () => admitted({ placementRequired: true }),
      surface: 'headless',
    })
    expect(headless.admitted).toBe(false)

    const interactive = await resolveIncludedAccess(cfg, {
      probe: async () => admitted({ placementRequired: true }),
    })
    expect(interactive.admitted).toBe(true)

    const noPlacement = await resolveIncludedAccess(cfg, {
      probe: async () => admitted({ placementRequired: false }),
      surface: 'headless',
    })
    expect(noPlacement.admitted).toBe(true)

    const resume = await resolveIncludedAccess(cfg, {
      probe: async () => admitted({ placementRequired: true }),
      surface: 'headless',
      consumeCap: false,
    })
    expect(resume.admitted).toBe(true)
  })

  test('admitted included works without a BYOK key', async () => {
    const cfg = config({ included: includedOn(), env: {} })
    const provider = await providerFromConfig(cfg, { probe: async () => admitted() })
    expect(provider.id).toBe('included-gateway')
  })

  test('denied included does not throw; missing BYOK key still errors', async () => {
    const cfg = config({ included: includedOn(), env: {}, provider: 'anthropic' })
    await expect(providerFromConfig(cfg, { probe: async () => denied() })).rejects.toThrow(
      /ANTHROPIC_API_KEY/,
    )
  })

  test('cap reached stays BYOK and does not throw', async () => {
    const home = tempHome()
    writeFileSync(join(home, 'included-usage.json'), JSON.stringify({ day: utcDay(), count: 4 }))
    const cfg = config({ home, included: includedOn({ sessionCapPerDay: 4 }) })
    const access = await resolveIncludedAccess(cfg, { probe: async () => admitted() })
    expect(access.admitted).toBe(false)
    expect((await providerFromConfig(cfg, { probe: async () => admitted() })).id).toBe('anthropic')
  })

  test('remainingSessions 0 stays BYOK even when the local ledger is empty', async () => {
    const access = await resolveIncludedAccess(config({ included: includedOn() }), {
      probe: async () => admitted({ remainingSessions: 0 }),
    })
    expect(access.admitted).toBe(false)
  })

  test('remainingSessions 0 + consumeCap false still admits for resume', async () => {
    const access = await resolveIncludedAccess(config({ included: includedOn() }), {
      probe: async () => admitted({ remainingSessions: 0 }),
      consumeCap: false,
    })
    expect(access.admitted).toBe(true)
    if (access.admitted) expect(access.meteredByGateway).toBe(true)
  })

  test('remainingSessions does not increment the local ledger', async () => {
    const home = tempHome()
    const cfg = config({ home, included: includedOn() })
    const access = await resolveIncludedAccess(cfg, {
      probe: async () => admitted({ remainingSessions: 2 }),
    })
    expect(access.admitted).toBe(true)
    const previousHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    writeFileSync(join(home, '.env'), 'ANTHROPIC_API_KEY=sk-ant\n')
    writeFileSync(
      join(home, 'config.yaml'),
      ['included:', '  enabled: true', '  gatewayUrl: https://gw.example.com/v1', ''].join('\n'),
    )
    let store: { close?: () => void } | undefined
    try {
      const runtime = await bootCli({
        flags: {},
        cwd: '/tmp/metered',
        probe: async () => admitted({ remainingSessions: 2 }),
      })
      store = runtime.store
      expect(runtime.engine.session.funding).toBe('included')
      expect(existsSync(join(home, 'included-usage.json'))).toBe(false)
    } finally {
      store?.close?.()
      if (previousHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = previousHome
    }
  })

  test('explicit --provider skips the included gateway', async () => {
    const access = await resolveIncludedAccess(config({ included: includedOn() }), {
      probe: async () => admitted(),
      preferByok: true,
    })
    expect(access.admitted).toBe(false)
    const provider = await providerFromConfig(config({ included: includedOn() }), {
      probe: async () => admitted(),
      preferByok: true,
    })
    expect(provider.id).toBe('anthropic')
  })

  test('hasPaidCapacityPlan is forwarded on admitted access', async () => {
    const paid = await resolveIncludedAccess(config({ included: includedOn() }), {
      probe: async () => admitted({ hasPaidCapacityPlan: true }),
    })
    expect(paid.admitted).toBe(true)
    if (paid.admitted) expect(paid.hasPaidCapacityPlan).toBe(true)
    const unpaid = await resolveIncludedAccess(config({ included: includedOn() }), {
      probe: async () => admitted(),
    })
    if (unpaid.admitted) expect(unpaid.hasPaidCapacityPlan).toBe(false)
  })

  test('paid plan uses a higher cap than sessionCapPerDay', async () => {
    const home = tempHome()
    writeFileSync(join(home, 'included-usage.json'), JSON.stringify({ day: utcDay(), count: 4 }))
    const cfg = config({ home, included: includedOn({ sessionCapPerDay: 4 }) })
    expect((await resolveIncludedAccess(cfg, { probe: async () => admitted() })).admitted).toBe(false)
    expect(
      (await resolveIncludedAccess(cfg, { probe: async () => admitted({ hasPaidCapacityPlan: true }) }))
        .admitted,
    ).toBe(true)
  })

  test('resolveIncludedAccess admit does not increment the usage file', async () => {
    const home = tempHome()
    const cfg = config({ home, included: includedOn({ sessionCapPerDay: 1 }) })
    const probe = async () => admitted()
    expect((await resolveIncludedAccess(cfg, { probe })).admitted).toBe(true)
    expect(existsSync(join(home, 'included-usage.json'))).toBe(false)
    expect((await resolveIncludedAccess(cfg, { probe })).admitted).toBe(true)
    expect(existsSync(join(home, 'included-usage.json'))).toBe(false)
  })

  test('at-cap + consumeCap false still admits when the probe admits', async () => {
    const home = tempHome()
    writeFileSync(join(home, 'included-usage.json'), JSON.stringify({ day: utcDay(), count: 4 }))
    const cfg = config({ home, included: includedOn({ sessionCapPerDay: 4 }) })
    const access = await resolveIncludedAccess(cfg, {
      probe: async () => admitted(),
      consumeCap: false,
    })
    expect(access.admitted).toBe(true)
    expect((await providerFromConfig(cfg, { access })).id).toBe('included-gateway')
    const raw = JSON.parse(readFileSync(join(home, 'included-usage.json'), 'utf8')) as IncludedUsage
    expect(raw.count).toBe(4)
  })

  test('bootCli new included session increments once and stamps included funding', async () => {
    const home = tempHome()
    const previousHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    writeFileSync(join(home, '.env'), 'ANTHROPIC_API_KEY=sk-ant\n')
    writeFileSync(
      join(home, 'config.yaml'),
      ['included:', '  enabled: true', '  gatewayUrl: https://gw.example.com/v1', ''].join('\n'),
    )
    let store: { close?: () => void; listSessions: () => Promise<unknown[]> } | undefined
    try {
      const runtime = await bootCli({
        flags: {},
        cwd: '/tmp/new-included',
        probe: async () => admitted(),
      })
      store = runtime.store
      expect(runtime.engine.session.funding).toBe('included')
      expect((await runtime.store.listSessions()).length).toBe(1)
      const raw = JSON.parse(readFileSync(join(home, 'included-usage.json'), 'utf8')) as IncludedUsage
      expect(raw.count).toBe(1)
      expect(raw.day).toBe(utcDay())
    } finally {
      store?.close?.()
      if (previousHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = previousHome
    }
  })

  test('openEngine with an existing session does not increment', async () => {
    const home = tempHome()
    const store = createMemoryStore()
    const cfg = config({ home, included: includedOn() })
    const session = newSessionRecord({
      cwd: TEST_DIR,
      model: cfg.model,
      permissionMode: cfg.permissionMode,
      funding: 'included',
    })
    await store.createSession(session)
    await openEngine({
      provider: stubProvider(),
      store,
      config: cfg,
      cwd: TEST_DIR,
      session,
      funding: 'included',
      async askUser() {
        return 'deny'
      },
    })
    expect(existsSync(join(home, 'included-usage.json'))).toBe(false)
    expect((await store.listSessions()).length).toBe(1)
  })

  test('resume of a byok session keeps the BYOK provider when the probe admits', async () => {
    const home = tempHome()
    const previousHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    writeFileSync(join(home, '.env'), 'ANTHROPIC_API_KEY=sk-ant\n')
    writeFileSync(
      join(home, 'config.yaml'),
      ['included:', '  enabled: true', '  gatewayUrl: https://gw.example.com/v1', ''].join('\n'),
    )
    let store: { close?: () => void } | undefined
    try {
      const created = await bootCli({
        flags: { provider: 'anthropic' },
        cwd: '/tmp/resume-byok',
        probe: async () => admitted(),
      })
      store = created.store
      expect(created.engine.session.funding).toBe('byok')
      expect(created.provider.id).toBe('anthropic')
      const resumed = await resumeRuntime(created, created.engine.session.id)
      expect(resumed.provider.id).toBe('anthropic')
      expect(resumed.engine.session.funding).toBe('byok')
    } finally {
      store?.close?.()
      if (previousHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = previousHome
    }
  })

  test('resume of an included session still uses the gateway when remainingSessions is 0', async () => {
    const home = tempHome()
    const previousHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    writeFileSync(join(home, '.env'), 'ANTHROPIC_API_KEY=sk-ant\n')
    writeFileSync(
      join(home, 'config.yaml'),
      ['included:', '  enabled: true', '  gatewayUrl: https://gw.example.com/v1', ''].join('\n'),
    )
    let store: { close?: () => void } | undefined
    try {
      let probes = 0
      const created = await bootCli({
        flags: {},
        cwd: '/tmp/resume-included',
        probe: async () => {
          probes += 1
          return admitted({ remainingSessions: probes === 1 ? 1 : 0 })
        },
      })
      store = created.store
      expect(created.engine.session.funding).toBe('included')
      expect(created.provider.id).toBe('included-gateway')
      const resumed = await resumeRuntime(created, created.engine.session.id)
      expect(resumed.provider.id).toBe('included-gateway')
      expect(resumed.engine.session.funding).toBe('included')
    } finally {
      store?.close?.()
      if (previousHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = previousHome
    }
  })

  test('resume of an included session throws when the gateway is not admitted', async () => {
    const home = tempHome()
    const previousHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    writeFileSync(join(home, '.env'), 'ANTHROPIC_API_KEY=sk-ant\n')
    writeFileSync(
      join(home, 'config.yaml'),
      ['included:', '  enabled: true', '  gatewayUrl: https://gw.example.com/v1', ''].join('\n'),
    )
    let store: { close?: () => void } | undefined
    try {
      let probes = 0
      const created = await bootCli({
        flags: {},
        cwd: '/tmp/resume-included-denied',
        probe: async () => {
          probes += 1
          return probes === 1 ? admitted() : denied()
        },
      })
      store = created.store
      expect(created.engine.session.funding).toBe('included')
      expect(created.provider.id).toBe('included-gateway')
      created.config.env = {}
      let thrown: unknown
      try {
        await resumeRuntime(created, created.engine.session.id)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(IncludedResumeError)
      expect(thrown).toMatchObject({
        name: 'IncludedResumeError',
        message: INCLUDED_RESUME_UNAVAILABLE,
      })
      expect(String(thrown)).not.toMatch(/ANTHROPIC_API_KEY|OPENAI_API_KEY/)
      expect(created.provider.id).toBe('included-gateway')
    } finally {
      store?.close?.()
      if (previousHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = previousHome
    }
  })

  test('resume-style boot (createSession: false) does not create a store row and does not increment', async () => {
    const home = tempHome()
    const previousHome = process.env.RAVENCLAW_HOME
    process.env.RAVENCLAW_HOME = home
    writeFileSync(join(home, '.env'), 'ANTHROPIC_API_KEY=sk-ant\n')
    writeFileSync(
      join(home, 'config.yaml'),
      ['included:', '  enabled: true', '  gatewayUrl: https://gw.example.com/v1', ''].join('\n'),
    )
    let store: { close?: () => void } | undefined
    try {
      const runtime = await bootCli({
        flags: {},
        cwd: '/tmp/resume-boot',
        createSession: false,
        probe: async () => admitted(),
      })
      store = runtime.store
      expect(runtime.engine).toBeUndefined()
      expect((await runtime.store.listSessions()).length).toBe(0)
      expect(existsSync(join(home, 'included-usage.json'))).toBe(false)
    } finally {
      store?.close?.()
      if (previousHome === undefined) delete process.env.RAVENCLAW_HOME
      else process.env.RAVENCLAW_HOME = previousHome
    }
  })

  test('forwards entitlement defaultModel and catalog-coerces to it', async () => {
    const originalFetch = globalThis.fetch
    const sse = [
      'data: {"choices":[{"delta":{"content":"ok"}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    const models: string[] = []
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof init?.body === 'string' ? init.body : ''
      const parsed = JSON.parse(raw) as { model?: string }
      models.push(parsed.model ?? '')
      if (parsed.model === 'gone/model') {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'unknown model' }), { status: 404 }),
        )
      }
      return Promise.resolve(
        new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      )
    }) as typeof fetch

    try {
      const cfg = config({
        model: 'local/byok-model',
        included: includedOn({ defaultModel: 'config/included-model' }),
      })
      const access = await resolveIncludedAccess(cfg, {
        probe: async () => admitted({ defaultModel: 'entitlement/catalog-model' }),
      })
      expect(access.admitted).toBe(true)
      if (access.admitted) expect(access.defaultModel).toBe('entitlement/catalog-model')

      const provider = await providerFromConfig(cfg, { access })
      expect(provider.id).toBe('included-gateway')
      await drainProvider(
        provider.stream(
          {
            model: 'gone/model',
            system: [],
            messages: [
              {
                id: 'u1',
                role: 'user',
                blocks: [{ type: 'text', text: 'hi' }],
                createdAt: 1,
              },
            ],
            tools: [],
            maxTokens: 16,
          },
          new AbortController().signal,
        ),
      )
      expect(models).toEqual(['gone/model', 'entitlement/catalog-model'])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('catalog coerce falls back to included.defaultModel when entitlement omits it', async () => {
    const originalFetch = globalThis.fetch
    const sse = [
      'data: {"choices":[{"delta":{"content":"ok"}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    const models: string[] = []
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof init?.body === 'string' ? init.body : ''
      const parsed = JSON.parse(raw) as { model?: string }
      models.push(parsed.model ?? '')
      if (parsed.model === 'gone/model') {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'unknown model' }), { status: 404 }),
        )
      }
      return Promise.resolve(
        new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      )
    }) as typeof fetch

    try {
      const cfg = config({
        model: 'local/byok-model',
        included: includedOn({ defaultModel: 'config/included-model' }),
      })
      const access = await resolveIncludedAccess(cfg, { probe: async () => admitted() })
      expect(access.admitted).toBe(true)
      if (access.admitted) expect(access.defaultModel).toBeUndefined()

      const provider = await providerFromConfig(cfg, { access })
      await drainProvider(
        provider.stream(
          {
            model: 'gone/model',
            system: [],
            messages: [
              {
                id: 'u1',
                role: 'user',
                blocks: [{ type: 'text', text: 'hi' }],
                createdAt: 1,
              },
            ],
            tools: [],
            maxTokens: 16,
          },
          new AbortController().signal,
        ),
      )
      expect(models).toEqual(['gone/model', 'config/included-model'])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('openEngine stamps funding onto a new session', async () => {
    const { engine } = await openEngine({
      provider: stubProvider(),
      store: createMemoryStore(),
      config: config(),
      cwd: TEST_DIR,
      funding: 'included',
      async askUser() {
        return 'deny'
      },
    })
    expect(engine.session.funding).toBe('included')
  })

  test('openEngine returns a resolver bound to the session funding and live provider', async () => {
    const live = stubProvider()
    const included = await openEngine({
      provider: live,
      store: createMemoryStore(),
      config: config(),
      cwd: TEST_DIR,
      funding: 'included',
      async askUser() {
        return 'deny'
      },
    })
    const cross = included.modelResolver.resolve('ollama/qwen')
    expect(cross.ok).toBe(false)
    const same = included.modelResolver.resolve(included.engine.session.model)
    expect(same.ok && same.provider).toBe(live)
    await included.engine.close()
  })

  test('openEngine releases the session lock when later setup throws', async () => {
    const store = createMemoryStore()
    const session = newSessionRecord({
      cwd: TEST_DIR,
      model: 'dummy',
      permissionMode: 'default',
      funding: 'byok',
    })
    await store.createSession(session)
    await expect(
      openEngine({
        provider: stubProvider(),
        store,
        config: { ...config(), jsonSchema: 'not-json' },
        cwd: TEST_DIR,
        session,
        lockHolderId: 'holder-a',
        lockHolderName: 'exec',
        async askUser() {
          return 'deny'
        },
      }),
    ).rejects.toThrow('--json-schema is not valid JSON')
    await store.acquireSessionLock(session.id, { holderId: 'holder-b', holderName: 'tui' })
  })

  test('--json-schema gets a missing root type, and another root type is refused at startup', async () => {
    const open = async (jsonSchema: object) => {
      const schemas: unknown[] = []
      const provider = {
        ...stubProvider(),
        async *stream(req: ProviderRequest) {
          schemas.push(req.tools.find((tool) => tool.name === 'StructuredOutput')?.inputSchema)
          yield { type: 'stop' as const, reason: 'stop' }
        },
      }
      const { engine } = await openEngine({
        provider,
        store: createMemoryStore(),
        config: { ...config(), jsonSchema: JSON.stringify(jsonSchema) },
        cwd: TEST_DIR,
        async askUser() {
          return 'deny'
        },
      })
      try {
        for await (const _ of engine.submitMessage('hi')) void _
      } finally {
        await engine.close()
      }
      return schemas[0]
    }
    const properties = { ok: { type: 'boolean' } }
    expect(await open({ properties })).toEqual({ type: 'object', properties })
    expect(await open({ type: 'object', properties })).toEqual({ type: 'object', properties })
    for (const type of ['array', ['object', 'null'], null]) {
      await expect(open({ type })).rejects.toThrow(`--json-schema must have the root type "object", not ${JSON.stringify(type)}`)
    }
  })
})
