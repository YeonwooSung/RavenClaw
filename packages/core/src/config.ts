import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultModelId, getModelProfile } from './cost/models'
import { ravenclawHome } from './home'
import { profileOverridesFor } from './model/resolve'
import type { ModelProfile, PermissionMode } from './types'
import { parseYamlMap, stripWrappingQuotes, upsertYamlTopLevelScalar } from './config/yaml'

export type ProviderKind = 'anthropic' | 'openai_compat' | 'ollama' | 'vllm' | 'orcarouter' | 'chatgpt_plan'

export type TerminalBackendKind = 'local' | 'docker'

export const SYNTAX_THEMES = ['dark', 'light', 'off'] as const
export type SyntaxTheme = (typeof SYNTAX_THEMES)[number]
export const DEFAULT_SYNTAX_THEME = SYNTAX_THEMES[0]

export function isSyntaxTheme(value: string): value is SyntaxTheme {
  return SYNTAX_THEMES.some((theme) => theme === value)
}

export interface TerminalConfig {
  backend: TerminalBackendKind
  image?: string
}

export interface IncludedConfig {
  gatewayUrl: string
  enabled?: boolean
  sessionCapPerDay?: number
  defaultModel?: string
}

export type McpTransportKind = 'stdio' | 'http' | 'sse'

export interface McpServerConfig {
  name: string
  type?: McpTransportKind
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  /** If set, only these server-native tool names are loaded. */
  tools?: string[]
  /** Applied after `tools`. */
  excludeTools?: string[]
  oauth?: McpOAuthConfig
}

export interface McpOAuthConfig {
  clientId: string
  scope?: string
  redirectPort?: number
  authorizationUrl?: string
  tokenUrl?: string
}

export interface McpConfig {
  servers: McpServerConfig[]
}

export interface AuxiliaryConfig {
  compact?: string
  title?: string
}

export interface ToolsConfig {
  network?: boolean
}

export interface ReviewConfig {
  background?: boolean
}

export interface JobConfig {
  autoCommit?: boolean
}

export interface SlackConfig {
  enabled: boolean
  appToken: string
  botToken: string
  allowFrom: string[]
  channels: string[]
  mentionOnly: boolean
}

export interface DiscordConfig {
  enabled: boolean
  token: string
  allowFrom: string[]
  channels: string[]
  mentionOnly: boolean
}

export interface RavenClawConfig {
  model: string
  provider: ProviderKind
  permissionMode: PermissionMode
  maxRounds: number
  childMaxRounds: number
  /** Deepest nested agent level. Root is 0; a child at this depth cannot spawn. */
  maxAgentDepth: number
  compact: { enabled: boolean; llmSummarize: boolean }
  ads: { feedUrl: string }
  included?: IncludedConfig
  contextWindow?: number
  prices?: Record<string, ModelPriceFields>
  terminal?: TerminalConfig
  mcp: McpConfig
  auxiliary?: AuxiliaryConfig
  specialistModel?: string
  tools?: ToolsConfig
  slack?: SlackConfig
  discord?: DiscordConfig
  review?: ReviewConfig
  job?: JobConfig
  syntaxTheme?: SyntaxTheme
  instructionFiles: InstructionFilesMode
}

export interface ModelPriceFields {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

export interface ConfigFlags {
  provider?: ProviderKind
  model?: string
  permissionMode?: PermissionMode
  dontAsk?: boolean
  fallbackModel?: string
  allowedTools?: string[]
  worktree?: boolean | string
  jsonSchema?: string
  agent?: string
  bare?: boolean
  addDir?: string[]
  cwd?: string
  effort?: string
  listen?: string
  verifyOnStop?: boolean
  /** CLI only: trust the project the process starts in, for this run. SDK sessions use their own option. */
  trustProject?: boolean
}

export interface ResolvedEnv {
  OPENAI_API_KEY?: string
  ANTHROPIC_API_KEY?: string
  OPENAI_BASE_URL?: string
  ORCAROUTER_API_KEY?: string
  ORCAROUTER_BASE_URL?: string
  OLLAMA_HOST?: string
  OLLAMA_API_KEY?: string
  VLLM_BASE_URL?: string
  VLLM_API_KEY?: string
  RAVENCLAW_INCLUDED_TOKEN?: string
}

export interface ResolvedConfig extends RavenClawConfig {
  home: string
  env: ResolvedEnv
  profile: ModelProfile
  fallbackModel?: string
  allowedTools?: string[]
  jsonSchema?: string
  agent?: string
  bare?: boolean
  addDir?: string[]
  effort?: string
}

const PROVIDERS = new Set<ProviderKind>([
  'chatgpt_plan',
  'anthropic',
  'openai_compat',
  'ollama',
  'vllm',
  'orcarouter',
])

export const OLLAMA_DEFAULT_HOST = 'http://127.0.0.1:11434'
export const OLLAMA_DEFAULT_MODEL = 'llama3.2'
export const VLLM_DEFAULT_BASE_URL = 'http://127.0.0.1:8000/v1'
export const VLLM_DEFAULT_MODEL = 'local-model'
export const ORCAROUTER_DEFAULT_BASE_URL = 'https://api.orcarouter.ai/v1'
export const ORCAROUTER_DEFAULT_MODEL = 'orcarouter/auto'
const PERMISSION_MODES = new Set<PermissionMode>([
  'default',
  'acceptEdits',
  'plan',
  'dontAsk',
])
const TERMINAL_BACKENDS = new Set<TerminalBackendKind>(['local', 'docker'])

export const INSTRUCTION_FILES_MODES = ['claude', 'agents-fallback', 'both'] as const
export type InstructionFilesMode = (typeof INSTRUCTION_FILES_MODES)[number]

export function isInstructionFilesMode(value: string): value is InstructionFilesMode {
  return (INSTRUCTION_FILES_MODES as readonly string[]).includes(value)
}

const ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_BASE_URL',
  'OLLAMA_HOST',
  'OLLAMA_API_KEY',
  'VLLM_BASE_URL',
  'VLLM_API_KEY',
  'ORCAROUTER_API_KEY',
  'ORCAROUTER_BASE_URL',
  'RAVENCLAW_INCLUDED_TOKEN',
] as const

export function defaultConfig(): RavenClawConfig {
  return {
    model: defaultModelId('anthropic'),
    provider: 'anthropic',
    permissionMode: 'default',
    maxRounds: 80,
    childMaxRounds: 30,
    maxAgentDepth: 2,
    compact: { enabled: true, llmSummarize: true },
    ads: { feedUrl: '' },
    included: { gatewayUrl: '', enabled: false, sessionCapPerDay: 4 },
    mcp: { servers: [] },
    syntaxTheme: DEFAULT_SYNTAX_THEME,
    instructionFiles: 'both',
  }
}

export function parseConfigYaml(text: string): Partial<RavenClawConfig> {
  const raw = parseYamlMap(text)
  const out: Partial<RavenClawConfig> = {}

  const model = asString(raw.model)
  if (model !== undefined) out.model = model

  const provider = asString(raw.provider)
  if (provider !== undefined && isProviderKind(provider)) out.provider = provider

  const permissionMode = asString(raw.permissionMode)
  if (permissionMode !== undefined && isPermissionMode(permissionMode)) {
    out.permissionMode = permissionMode
  }

  const instructionFiles = asString(raw.instructionFiles)
  if (instructionFiles !== undefined && isInstructionFilesMode(instructionFiles)) {
    out.instructionFiles = instructionFiles
  }
  const syntaxTheme = asString(raw.syntaxTheme)
  if (syntaxTheme !== undefined && isSyntaxTheme(syntaxTheme)) out.syntaxTheme = syntaxTheme

  const maxRounds = asNumber(raw.maxRounds)
  if (maxRounds !== undefined) out.maxRounds = maxRounds

  const childMaxRounds = asNumber(raw.childMaxRounds)
  if (childMaxRounds !== undefined) out.childMaxRounds = childMaxRounds

  // Integers >= 1 only; anything else is ignored (default 2).
  const maxAgentDepth = asNumber(raw.maxAgentDepth)
  if (maxAgentDepth !== undefined && Number.isSafeInteger(maxAgentDepth) && maxAgentDepth >= 1) {
    out.maxAgentDepth = maxAgentDepth
  }

  const compactRaw = asMap(raw.compact)
  if (compactRaw) {
    const compact: { enabled: boolean; llmSummarize: boolean } = {
      enabled: defaultConfig().compact.enabled,
      llmSummarize: defaultConfig().compact.llmSummarize,
    }
    const enabled = asBoolean(compactRaw.enabled)
    if (enabled !== undefined) compact.enabled = enabled
    const llmSummarize = asBoolean(compactRaw.llmSummarize)
    if (llmSummarize !== undefined) compact.llmSummarize = llmSummarize
    out.compact = compact
  }

  const adsRaw = asMap(raw.ads)
  if (adsRaw) {
    const feedUrl = adsRaw.feedUrl
    out.ads = { feedUrl: feedUrl === undefined || feedUrl === null ? '' : String(feedUrl) }
  }

  const includedRaw = asMap(raw.included)
  if (includedRaw) {
    const gatewayUrl = includedRaw.gatewayUrl
    const included: IncludedConfig = {
      gatewayUrl: gatewayUrl === undefined || gatewayUrl === null ? '' : String(gatewayUrl),
    }
    const enabled = asBoolean(includedRaw.enabled)
    if (enabled !== undefined) included.enabled = enabled
    const sessionCapPerDay = asNumber(includedRaw.sessionCapPerDay)
    if (sessionCapPerDay !== undefined) included.sessionCapPerDay = sessionCapPerDay
    const defaultModel = asString(includedRaw.defaultModel)
    if (defaultModel !== undefined) included.defaultModel = defaultModel
    out.included = included
  }

  const terminalRaw = asMap(raw.terminal)
  if (terminalRaw) {
    const backend = asString(terminalRaw.backend)
    if (backend !== undefined && isTerminalBackendKind(backend)) {
      const terminal: TerminalConfig = { backend }
      const image = asString(terminalRaw.image)
      if (image !== undefined && image !== '') terminal.image = image
      out.terminal = terminal
    }
  }

  const mcpRaw = asMap(raw.mcp)
  if (mcpRaw) out.mcp = parseMcpConfig(mcpRaw)

  const contextWindow = asNumber(raw.contextWindow)
  if (contextWindow !== undefined) out.contextWindow = contextWindow

  const pricesRaw = asMap(raw.prices)
  if (pricesRaw) {
    const prices: Record<string, ModelPriceFields> = {}
    for (const [id, value] of Object.entries(pricesRaw)) {
      const fields = asMap(value)
      if (!fields) continue
      const entry: ModelPriceFields = {}
      const input = asNumber(fields.input)
      if (input !== undefined) entry.input = input
      const output = asNumber(fields.output)
      if (output !== undefined) entry.output = output
      const cacheRead = asNumber(fields.cacheRead)
      if (cacheRead !== undefined) entry.cacheRead = cacheRead
      const cacheWrite = asNumber(fields.cacheWrite)
      if (cacheWrite !== undefined) entry.cacheWrite = cacheWrite
      prices[id] = entry
    }
    out.prices = prices
  }

  const auxiliaryRaw = asMap(raw.auxiliary)
  if (auxiliaryRaw) {
    const auxiliary: AuxiliaryConfig = {}
    const compactModel = asString(auxiliaryRaw.compact)
    if (compactModel !== undefined) auxiliary.compact = compactModel
    const titleModel = asString(auxiliaryRaw.title)
    if (titleModel !== undefined) auxiliary.title = titleModel
    out.auxiliary = auxiliary
  }

  const specialistModel = asString(raw.specialistModel)
  if (specialistModel !== undefined) out.specialistModel = specialistModel

  const toolsRaw = asMap(raw.tools)
  if (toolsRaw) {
    const tools: ToolsConfig = {}
    const network = asBoolean(toolsRaw.network)
    if (network !== undefined) tools.network = network
    out.tools = tools
  }

  const slackRaw = asMap(raw.slack)
  if (slackRaw) out.slack = parseSlackConfig(slackRaw)

  const discordRaw = asMap(raw.discord)
  if (discordRaw) out.discord = parseDiscordConfig(discordRaw)

  const reviewRaw = asMap(raw.review)
  if (reviewRaw) {
    out.review = { background: asBoolean(reviewRaw.background) === true }
  }

  const jobRaw = asMap(raw.job)
  if (jobRaw) {
    const job: JobConfig = {}
    const autoCommit = asBoolean(jobRaw.autoCommit)
    if (autoCommit !== undefined) job.autoCommit = autoCommit
    out.job = job
  }

  return out
}

export function loadDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const trimmed = line.startsWith('export ') ? line.slice(7).trim() : line
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    out[key] = stripWrappingQuotes(trimmed.slice(eq + 1).trim())
  }
  return out
}

export function resolveProviderModel(opts: {
  flags?: ConfigFlags
  config: Partial<Pick<RavenClawConfig, 'provider' | 'model'>>
  env: ResolvedEnv
}): { provider: ProviderKind; model: string } {
  const provider =
    opts.flags?.provider ?? opts.config.provider ?? inferProviderFromEnv(opts.env)
  if (provider === undefined) {
    throw new Error(
      'No provider configured. Set provider in config.yaml (anthropic | openai_compat | ollama | vllm | orcarouter | chatgpt_plan) or export ANTHROPIC_API_KEY / OPENAI_API_KEY / OLLAMA_HOST / VLLM_BASE_URL / ORCAROUTER_API_KEY.',
    )
  }
  const configuredModel = provider === 'chatgpt_plan' && opts.config.provider !== 'chatgpt_plan'
    ? undefined
    : opts.config.model
  const model = opts.flags?.model ?? configuredModel ?? defaultModelForProvider(provider)
  return { provider, model }
}

export function defaultModelForProvider(provider: ProviderKind): string {
  if (provider === 'chatgpt_plan') return 'auto'
  if (provider === 'ollama') return OLLAMA_DEFAULT_MODEL
  if (provider === 'vllm') return VLLM_DEFAULT_MODEL
  if (provider === 'orcarouter') return ORCAROUTER_DEFAULT_MODEL
  if (provider === 'openai_compat') return defaultModelId('openai')
  return defaultModelId('anthropic')
}

export function normalizeOpenAiBaseUrl(raw: string): string {
  let url = raw.trim()
  if (url === '') return url
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) url = `http://${url}`
  url = url.replace(/\/+$/, '')
  if (!url.endsWith('/v1')) url = `${url}/v1`
  return url
}

export function loadConfig(opts?: { home?: string; flags?: ConfigFlags }): ResolvedConfig {
  const home = opts?.home ?? ravenclawHome()
  const flags = opts?.flags
  const yamlText = readIfExists(join(home, 'config.yaml'))
  const parsed = yamlText === undefined ? {} : parseConfigYaml(yamlText)
  const fileEnv = loadDotEnv(readIfExists(join(home, '.env')) ?? '')
  const env = resolveEnv(fileEnv)
  const { provider, model } = resolveProviderModel({
    ...(flags !== undefined ? { flags } : {}),
    config: pickedProviderModel(parsed),
    env,
  })

  const base = defaultConfig()
  const permissionMode = flags?.dontAsk
    ? 'dontAsk'
    : (flags?.permissionMode ?? parsed.permissionMode ?? base.permissionMode)

  const resolved: ResolvedConfig = {
    model,
    provider,
    permissionMode,
    maxRounds: parsed.maxRounds ?? base.maxRounds,
    childMaxRounds: parsed.childMaxRounds ?? base.childMaxRounds,
    maxAgentDepth: parsed.maxAgentDepth ?? base.maxAgentDepth,
    compact: {
      enabled: parsed.compact?.enabled ?? base.compact.enabled,
      llmSummarize: parsed.compact?.llmSummarize ?? base.compact.llmSummarize,
    },
    ads: { feedUrl: parsed.ads?.feedUrl ?? base.ads.feedUrl },
    included: resolveIncluded(parsed.included, base.included),
    mcp: { servers: parsed.mcp?.servers ?? base.mcp.servers },
    instructionFiles: parsed.instructionFiles ?? base.instructionFiles,
    syntaxTheme: parsed.syntaxTheme ?? DEFAULT_SYNTAX_THEME,
    home,
    env,
    profile: getModelProfile(model, profileOverridesFor(overrideSource(model, parsed), model)),
  }
  if (parsed.contextWindow !== undefined) resolved.contextWindow = parsed.contextWindow
  if (parsed.prices !== undefined) resolved.prices = parsed.prices
  if (parsed.terminal !== undefined) resolved.terminal = parsed.terminal
  if (parsed.auxiliary !== undefined) resolved.auxiliary = parsed.auxiliary
  if (parsed.specialistModel !== undefined) resolved.specialistModel = parsed.specialistModel
  if (parsed.tools !== undefined) resolved.tools = parsed.tools
  if (parsed.slack !== undefined) resolved.slack = resolveSlackConfig(parsed.slack, fileEnv)
  if (parsed.discord !== undefined) resolved.discord = resolveDiscordConfig(parsed.discord, fileEnv)
  if (parsed.review !== undefined) resolved.review = parsed.review
  resolved.job = { autoCommit: parsed.job?.autoCommit === true }
  if (flags?.fallbackModel !== undefined) resolved.fallbackModel = flags.fallbackModel
  if (flags?.allowedTools !== undefined && flags.allowedTools.length > 0) {
    resolved.allowedTools = flags.allowedTools
  }
  if (flags?.jsonSchema !== undefined) resolved.jsonSchema = flags.jsonSchema
  if (flags?.agent !== undefined) resolved.agent = flags.agent
  if (flags?.bare === true) resolved.bare = true
  if (flags?.addDir !== undefined && flags.addDir.length > 0) resolved.addDir = flags.addDir
  if (flags?.effort !== undefined) resolved.effort = flags.effort
  return resolved
}

function resolveIncluded(
  parsed: IncludedConfig | undefined,
  base: IncludedConfig | undefined,
): IncludedConfig {
  const included: IncludedConfig = {
    gatewayUrl: parsed?.gatewayUrl ?? base?.gatewayUrl ?? '',
    enabled: parsed?.enabled ?? base?.enabled ?? false,
    sessionCapPerDay: parsed?.sessionCapPerDay ?? base?.sessionCapPerDay ?? 4,
  }
  const defaultModel = parsed?.defaultModel ?? base?.defaultModel
  if (defaultModel !== undefined && defaultModel !== '') included.defaultModel = defaultModel
  return included
}

function pickedProviderModel(
  parsed: Partial<RavenClawConfig>,
): Partial<Pick<RavenClawConfig, 'provider' | 'model'>> {
  const out: Partial<Pick<RavenClawConfig, 'provider' | 'model'>> = {}
  if (parsed.provider !== undefined) out.provider = parsed.provider
  if (parsed.model !== undefined) out.model = parsed.model
  return out
}

function overrideSource(
  model: string,
  parsed: Partial<RavenClawConfig>,
): Pick<ResolvedConfig, 'model' | 'contextWindow' | 'prices'> {
  const out: Pick<ResolvedConfig, 'model' | 'contextWindow' | 'prices'> = { model }
  if (parsed.contextWindow !== undefined) out.contextWindow = parsed.contextWindow
  if (parsed.prices !== undefined) out.prices = parsed.prices
  return out
}

function resolveEnv(fileEnv: Record<string, string>): ResolvedEnv {
  const env: ResolvedEnv = {}
  for (const key of ENV_KEYS) {
    const value = firstNonEmpty(process.env[key], fileEnv[key])
    if (value !== undefined) env[key] = value
  }
  return env
}

function inferProviderFromEnv(env: ResolvedEnv): ProviderKind | undefined {
  if (firstNonEmpty(env.ANTHROPIC_API_KEY) !== undefined) return 'anthropic'
  if (firstNonEmpty(env.OLLAMA_HOST, env.OLLAMA_API_KEY) !== undefined) return 'ollama'
  if (firstNonEmpty(env.VLLM_BASE_URL, env.VLLM_API_KEY) !== undefined) return 'vllm'
  if (
    firstNonEmpty(env.OPENAI_API_KEY) !== undefined ||
    firstNonEmpty(env.OPENAI_BASE_URL) !== undefined
  ) {
    return 'openai_compat'
  }
  if (firstNonEmpty(env.ORCAROUTER_API_KEY) !== undefined) return 'orcarouter'
  return undefined
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (value !== undefined && value !== '') return value
  }
  return undefined
}

export function writeHomeInstructionFiles(home: string, mode: InstructionFilesMode): void {
  writeHomeConfigScalar(home, 'instructionFiles', mode)
}

export function writeHomeSyntaxTheme(home: string, theme: SyntaxTheme): void {
  writeHomeConfigScalar(home, 'syntaxTheme', theme)
}

function writeHomeConfigScalar(home: string, key: string, value: string): void {
  const path = join(home, 'config.yaml')
  const tmp = `${path}.${randomUUID()}.tmp`
  const next = upsertYamlTopLevelScalar(readIfExists(path) ?? '', key, value)
  try {
    writeFileSync(tmp, next, { mode: 0o600 })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function readIfExists(path: string): string | undefined {
  if (!existsSync(path)) return undefined
  return readFileSync(path, 'utf8')
}

function isProviderKind(value: string): value is ProviderKind {
  return PROVIDERS.has(value as ProviderKind)
}

function isPermissionMode(value: string): value is PermissionMode {
  return PERMISSION_MODES.has(value as PermissionMode)
}

function isTerminalBackendKind(value: string): value is TerminalBackendKind {
  return TERMINAL_BACKENDS.has(value as TerminalBackendKind)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function asMap(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (typeof item === 'string') out.push(item)
    else if (typeof item === 'number' && Number.isFinite(item)) out.push(String(item))
  }
  return out
}

function parseSlackConfig(raw: Record<string, unknown>): SlackConfig {
  return {
    enabled: asBoolean(raw.enabled) ?? false,
    appToken: asString(raw.appToken) ?? '',
    botToken: asString(raw.botToken) ?? '',
    allowFrom: asStringList(raw.allowFrom) ?? [],
    channels: asStringList(raw.channels) ?? [],
    mentionOnly: asBoolean(raw.mentionOnly) ?? true,
  }
}

function resolveSlackConfig(slack: SlackConfig, fileEnv: Record<string, string>): SlackConfig {
  return {
    ...slack,
    appToken: resolveSecretRef(slack.appToken, 'SLACK_APP_TOKEN', fileEnv),
    botToken: resolveSecretRef(slack.botToken, 'SLACK_BOT_TOKEN', fileEnv),
  }
}

function parseDiscordConfig(raw: Record<string, unknown>): DiscordConfig {
  return {
    enabled: asBoolean(raw.enabled) ?? false,
    token: asString(raw.token) ?? '',
    allowFrom: asStringList(raw.allowFrom) ?? [],
    channels: asStringList(raw.channels) ?? [],
    mentionOnly: asBoolean(raw.mentionOnly) ?? true,
  }
}

function resolveDiscordConfig(discord: DiscordConfig, fileEnv: Record<string, string>): DiscordConfig {
  return {
    ...discord,
    token: resolveSecretRef(discord.token, 'DISCORD_BOT_TOKEN', fileEnv),
  }
}

function resolveSecretRef(
  value: string,
  fallbackKey: string,
  fileEnv: Record<string, string>,
): string {
  const expanded = expandEnvRef(value, fileEnv)
  if (expanded !== '') return expanded
  return firstNonEmpty(process.env[fallbackKey], fileEnv[fallbackKey]) ?? ''
}

function expandEnvRef(value: string, fileEnv: Record<string, string>): string {
  const trimmed = value.trim()
  const match =
    /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed) ??
    /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed)
  if (!match) return trimmed
  const key = match[1]
  if (key === undefined) return ''
  return firstNonEmpty(process.env[key], fileEnv[key]) ?? ''
}

function parseMcpConfig(raw: Record<string, unknown>): McpConfig {
  const servers: McpServerConfig[] = []
  if (Array.isArray(raw.servers)) {
    for (const item of raw.servers) {
      const rec = asMap(item)
      if (!rec) continue
      const parsed = parseMcpServer(rec)
      if (parsed) servers.push(parsed)
    }
  }
  return { servers }
}

function parseMcpServer(rec: Record<string, unknown>): McpServerConfig | undefined {
  const name = asString(rec.name)
  if (name === undefined || name === '') return undefined
  const typeRaw = asString(rec.type)
  const type: McpTransportKind | undefined =
    typeRaw === 'http' || typeRaw === 'sse' || typeRaw === 'stdio' ? typeRaw : undefined
  const command = asString(rec.command)
  const url = asString(rec.url)
  const kind = type ?? (url ? 'http' : 'stdio')
  if (kind === 'stdio') {
    if (command === undefined || command === '') return undefined
  } else if (url === undefined || url === '') {
    return undefined
  }
  const server: McpServerConfig = { name }
  if (kind !== 'stdio') server.type = kind
  if (command !== undefined && command !== '') server.command = command
  if (url !== undefined && url !== '') server.url = url
  const args = asStringList(rec.args)
  if (args !== undefined) server.args = args
  const envRaw = asMap(rec.env)
  if (envRaw) {
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(envRaw)) {
      const text = asString(value)
      if (text !== undefined) env[key] = text
      else if (typeof value === 'number' && Number.isFinite(value)) env[key] = String(value)
      else if (typeof value === 'boolean') env[key] = value ? 'true' : 'false'
    }
    server.env = env
  }
  const headersRaw = asMap(rec.headers)
  if (headersRaw) {
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(headersRaw)) {
      const text = asString(value)
      if (text !== undefined) headers[key] = text
    }
    if (Object.keys(headers).length > 0) server.headers = headers
  }
  const tools = asStringList(rec.tools)
  if (tools !== undefined) server.tools = tools
  const excludeTools = asStringList(rec.excludeTools)
  if (excludeTools !== undefined) server.excludeTools = excludeTools
  const oauthRaw = asMap(rec.oauth)
  if (oauthRaw) {
    const clientId = asString(oauthRaw.clientId) ?? asString(oauthRaw.client_id)
    if (clientId !== undefined && clientId !== '') {
      const oauth: McpOAuthConfig = { clientId }
      const scope = asString(oauthRaw.scope)
      if (scope !== undefined) oauth.scope = scope
      const redirectPort = asNumber(oauthRaw.redirectPort) ?? asNumber(oauthRaw.redirect_port)
      if (redirectPort !== undefined) oauth.redirectPort = redirectPort
      const authorizationUrl = asString(oauthRaw.authorizationUrl) ?? asString(oauthRaw.authorization_url)
      if (authorizationUrl !== undefined) oauth.authorizationUrl = authorizationUrl
      const tokenUrl = asString(oauthRaw.tokenUrl) ?? asString(oauthRaw.token_url)
      if (tokenUrl !== undefined) oauth.tokenUrl = tokenUrl
      server.oauth = oauth
    }
  }
  return server
}
