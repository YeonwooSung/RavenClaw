import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const VERIFY_CAP = 8
const EXACT_SCRIPTS = ['test', 'lint', 'typecheck', 'check', 'tsc'] as const
const SCRIPT = /^(?:test|lint|typecheck|check|tsc)(?::[a-zA-Z0-9_.-]+)*$/

type PackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm' | 'cargo' | 'go' | 'python' | 'maven' | 'gradle' | 'cmake' | 'dotnet'

const MANIFESTS: ReadonlyArray<{ files: readonly string[]; manager: PackageManager }> = [
  { files: ['bun.lock', 'bun.lockb'], manager: 'bun' },
  { files: ['pnpm-lock.yaml'], manager: 'pnpm' },
  { files: ['yarn.lock'], manager: 'yarn' },
  { files: ['package-lock.json'], manager: 'npm' },
  { files: ['Cargo.toml'], manager: 'cargo' },
  { files: ['go.mod'], manager: 'go' },
  { files: ['pyproject.toml', 'requirements.txt', 'pytest.ini', 'uv.lock', 'setup.py'], manager: 'python' },
  { files: ['pom.xml'], manager: 'maven' },
  { files: ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'], manager: 'gradle' },
  { files: ['CMakeLists.txt'], manager: 'cmake' },
]

export function loadCodingPosture(cwd: string): string {
  if (cwd.length === 0) return ''
  const manager = detectPackageManager(cwd)
  const verifies = collectVerifyCommands(cwd, manager)
  if (manager === undefined && verifies.length === 0) return ''
  const lines: string[] = []
  if (manager !== undefined) lines.push(`package manager: ${manager}`)
  for (const command of verifies) lines.push(`verify: ${command}`)
  return lines.join('\n')
}

function detectPackageManager(cwd: string): PackageManager | undefined {
  for (const spec of MANIFESTS) {
    for (const file of spec.files) {
      if (isFile(join(cwd, file))) return spec.manager
    }
  }
  try {
    if (readdirSync(cwd).some(name => /\.(?:slnx?|csproj|fsproj|vbproj)$/i.test(name) && isFile(join(cwd, name)))) {
      return 'dotnet'
    }
  } catch {
    // Unreadable directories have no usable project hints.
  }
  return undefined
}

function collectVerifyCommands(cwd: string, manager: PackageManager | undefined): string[] {
  const out: string[] = []
  if (manager === 'cargo') out.push('cargo test')
  else if (manager === 'go') out.push('go test ./...')
  else if (manager === 'python') out.push(isFile(join(cwd, 'uv.lock')) ? 'uv run pytest' : 'python -m pytest')
  else if (manager === 'maven') out.push(isFile(join(cwd, 'mvnw')) ? './mvnw test' : 'mvn test')
  else if (manager === 'gradle') out.push(isFile(join(cwd, 'gradlew')) ? './gradlew test' : 'gradle test')
  else if (manager === 'dotnet') out.push('dotnet test')
  else if (manager === 'cmake') out.push('ctest --test-dir build --no-tests=error --output-on-failure')
  out.push(...packageJsonVerifies(cwd, manager).slice(0, VERIFY_CAP - out.length))
  return out
}

function packageJsonVerifies(cwd: string, manager: PackageManager | undefined): string[] {
  const scripts = readScripts(cwd)
  if (scripts === undefined) return []
  const runner = jsRunner(manager)
  return selectScriptNames(scripts).map((name) => `${runner} run ${name}`)
}

function selectScriptNames(scripts: Record<string, unknown>): string[] {
  const exact = EXACT_SCRIPTS.filter((name) => Object.hasOwn(scripts, name) && typeof scripts[name] === 'string')
  const prefixed = Object.keys(scripts)
    .filter((name) => name.includes(':') && isCheckScript(name) && typeof scripts[name] === 'string')
    .sort()
  return [...exact, ...prefixed].slice(0, VERIFY_CAP)
}

function jsRunner(manager: PackageManager | undefined): 'bun' | 'pnpm' | 'yarn' | 'npm' {
  if (manager === 'bun' || manager === 'pnpm' || manager === 'yarn' || manager === 'npm') {
    return manager
  }
  return 'npm'
}

function readScripts(cwd: string): Record<string, unknown> | undefined {
  let raw: string
  try {
    raw = readFileSync(join(cwd, 'package.json'), 'utf8')
  } catch {
    return undefined
  }
  let data: unknown
  try {
    data = JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
  const scripts = (data as { scripts?: unknown }).scripts
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return undefined
  return scripts as Record<string, unknown>
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile()
  } catch {
    return false
  }
}

function isCheckScript(name: string): boolean {
  return SCRIPT.test(name) && !/:(?:fix|watch|write|update)(?:$|:)/.test(name)
}

// Only recognize simple invocations whose exit status represents the check.
// Reject shell constructs we cannot interpret, including masked failures.
export function isVerificationCommand(command: string): boolean {
  if (/[\r\n|;<>#`$\\'"(){}]/.test(command)) return false
  const steps = command.split('&&')
  if (steps.some(step => !step.trim() || step.includes('&'))) return false
  const args = steps.at(-1)!.trim().split(/\s+/)
  while (/^[A-Za-z_]\w*=/.test(args[0] ?? '')) args.shift()
  if (args.some(arg => /^(?:--(?:help|version|fix|watch|write|dry-run|collect-only|listTests|list|if-present|passWithNoTests)|-h|-V)(?:=|$)/.test(arg))) return false
  if (args[0] === 'uv' && args[1] === 'run') args.splice(0, 2)
  if (args[0] === 'npx' || args[0] === 'bunx') args.shift()
  const [tool, sub, name] = args
  switch (tool) {
    case 'npm': case 'bun': case 'pnpm': case 'yarn':
      if (sub === 'run' || sub === 'run-script') return isCheckScript(name ?? '')
      return tool === 'npm' ? sub === 'test' : isCheckScript(sub ?? '')
    case 'python': case 'python3':
      return sub === '-m' && (name === 'pytest' || name === 'unittest')
    case 'go': case 'dotnet': case 'gradle': case './gradlew': case 'mvn': case './mvnw':
      return sub === 'test' && !args.some(arg => /^-D(?:skipTests|maven.test.skip)/.test(arg))
    case 'cargo': return sub === 'test' || sub === 'check' || sub === 'clippy'
    case 'node': return sub === '--test'
    case 'ruff': return sub === 'check'
    case 'make': return sub === 'check' || sub === 'test'
    case 'bash': case 'sh': return sub === 'scripts/ci-unit.sh'
    case 'tsc': case 'jest': case 'vitest': case 'pytest': case 'eslint': case 'ctest':
    case './scripts/ci-unit.sh':
      return true
    default: return false
  }
}
