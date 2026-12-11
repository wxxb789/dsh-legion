import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const VERSION = '8.30.1'
const BASE_URL = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}`

export interface GitleaksTarget {
  readonly archive: string
  readonly sha256: string
  readonly bin: string
}

export const TARGETS: Readonly<Record<string, GitleaksTarget>> = {
  'linux-x64': {
    archive: `gitleaks_${VERSION}_linux_x64.tar.gz`,
    sha256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
    bin: 'gitleaks',
  },
  'linux-arm64': {
    archive: `gitleaks_${VERSION}_linux_arm64.tar.gz`,
    sha256: 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080',
    bin: 'gitleaks',
  },
  'win32-x64': {
    archive: `gitleaks_${VERSION}_windows_x64.zip`,
    sha256: 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e',
    bin: 'gitleaks.exe',
  },
}

export function isDirectRun(importMetaUrl: string, argv: readonly string[] = process.argv): boolean {
  const entry = argv[1]
  if (entry === undefined) return false
  const canon = (p: string): string => { try { return realpathSync.native(resolve(p)) } catch { return resolve(p) } }
  const self = canon(fileURLToPath(importMetaUrl))
  const target = canon(entry)
  return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target
}

export function probeInstalledVersion(binPath: string): string {
  if (!existsSync(binPath)) return ''
  try {
    const res = Bun.spawnSync([binPath, 'version'], { stdout: 'pipe', stderr: 'ignore', windowsHide: true })
    return res.exitCode === 0 ? res.stdout.toString('utf8').trim() : ''
  } catch {
    return ''
  }
}

export function verifySha256(bytes: Uint8Array, expectedSha256: string): void {
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expectedSha256) {
    throw new Error(`gitleaks checksum mismatch: expected ${expectedSha256}, got ${actual}`)
  }
}

export function extractCommand(
  archivePath: string,
  dest: string,
  bin: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (archivePath.endsWith('.zip')) {
    if (platform === 'win32') {
      const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows'
      const windowsTar = join(systemRoot, 'System32', 'tar.exe')
      if (existsSync(windowsTar)) {
        return [windowsTar, '-xf', archivePath, '-C', dest, bin]
      }
      return [
        'powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replace(/'/gu, "''")}' -DestinationPath '${dest.replace(/'/gu, "''")}' -Force`,
      ]
    }
    return ['unzip', '-o', archivePath, bin, '-d', dest]
  }
  return ['tar', '-xzf', archivePath, '-C', dest, bin]
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const key = `${process.platform}-${process.arch}`
  const target = TARGETS[key]
  if (target === undefined) throw new Error(`unsupported gitleaks platform: ${key}`)

  const runnerTemp = env.RUNNER_TEMP
  const githubPath = env.GITHUB_PATH
  if (!runnerTemp || !githubPath) throw new Error('RUNNER_TEMP and GITHUB_PATH are required')

  const dest = join(runnerTemp, `dsh-legion-gitleaks-${VERSION}`)
  const binPath = join(dest, target.bin)
  mkdirSync(dest, { recursive: true })

  if (probeInstalledVersion(binPath) !== VERSION) {
    const response = await fetch(`${BASE_URL}/${target.archive}`, { signal: AbortSignal.timeout(60_000) })
    if (!response.ok) throw new Error(`failed to download ${target.archive}: HTTP ${String(response.status)}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    verifySha256(bytes, target.sha256)
    const archivePath = join(dest, target.archive)
    await Bun.write(archivePath, bytes)
    const extract = Bun.spawnSync(extractCommand(archivePath, dest, target.bin, process.platform, env), {
      stdout: 'inherit', stderr: 'inherit', windowsHide: true,
    })
    if (extract.exitCode !== 0) throw new Error(`failed to extract ${target.archive}`)
    if (process.platform !== 'win32') chmodSync(binPath, 0o755)
  }

  if (probeInstalledVersion(binPath) !== VERSION) {
    throw new Error(`gitleaks version check failed at ${binPath}`)
  }
  appendFileSync(githubPath, `${dest}\n`)
}

if (isDirectRun(import.meta.url)) {
  await main()
}
