import { copyFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { BUN_ISOLATION_FLAGS } from '../packages/core/src/bun-flags'

const root = resolve(import.meta.dir, '..')
const cli = join(root, 'packages', 'cli')

type Manifest = {
  version: string
  private?: boolean
  files: string[]
  dependencies: Record<string, string>
}

async function packCli(destination: string) {
  const stage = mkdtempSync(join(tmpdir(), 'ravenclaw-cli-pack-'))
  try {
    const manifest: Manifest = await Bun.file(join(cli, 'package.json')).json()
    for (const [name, specifier] of Object.entries(manifest.dependencies)) {
      if (!specifier.startsWith('workspace:')) continue
      if (specifier !== 'workspace:*' || !name.startsWith('@ravenclaw/')) {
        throw new Error(`Unsupported CLI workspace dependency ${name}: ${specifier}`)
      }
      const publicPackage = join(root, 'packages', name.slice('@ravenclaw/'.length))
      const dependency: Manifest = await Bun.file(join(publicPackage, 'package.json')).json()
      if (dependency.private) throw new Error(`Private CLI runtime dependency: ${name}`)
      manifest.dependencies[name] = dependency.version
    }
    manifest.files = [...manifest.files, 'NOTICE']

    for (const folder of ['bin', 'src']) cpSync(join(cli, folder), join(stage, folder), { recursive: true })
    copyFileSync(join(root, 'packages', 'durable', 'NOTICE'), join(stage, 'NOTICE'))
    copyFileSync(join(root, 'LICENSE'), join(stage, 'LICENSE'))
    await Bun.write(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')

    // Replace the workspace bridge with the private runtime for the published artifact.
    const bundle = await Bun.build({
      entrypoints: [join(cli, 'src', 'durable-runtime.ts')],
      target: 'bun',
      external: ['@ravenclaw/core'],
    })
    const [runtime] = bundle.outputs
    if (!bundle.success || bundle.outputs.length !== 1 || runtime === undefined) {
      throw new Error(`Could not bundle the CLI durable runtime. ${bundle.logs.join('\n')}`)
    }
    await Bun.write(join(stage, 'src', 'durable-runtime.ts'), runtime)

    const result = Bun.spawnSync([process.execPath, ...BUN_ISOLATION_FLAGS, 'pm', 'pack', '--destination', destination], {
      cwd: stage,
      stdout: 'inherit',
      stderr: 'inherit',
    })
    if (result.exitCode !== 0) throw new Error('Could not pack the CLI')
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

const destination = process.argv[2]
if (destination === undefined || destination === '') throw new Error('A pack destination is required')
await packCli(resolve(destination))
