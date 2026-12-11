import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

const VERSION = '8.30.1'
const BASE_URL = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}`

const TARGETS: Readonly<Record<string, { readonly archive: string; readonly sha256: string; readonly bin: string }>> = {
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

const key = `${process.platform}-${process.arch}`
const target = TARGETS[key]
if (target === undefined) throw new Error(`unsupported gitleaks platform: ${key}`)

const runnerTemp = process.env.RUNNER_TEMP
const githubPath = process.env.GITHUB_PATH
if (!runnerTemp || !githubPath) throw new Error('RUNNER_TEMP and GITHUB_PATH are required')

const dest = join(runnerTemp, `dsh-legion-gitleaks-${VERSION}`)
const binPath = join(dest, target.bin)
mkdirSync(dest, { recursive: true })

function installedVersion(): string {
  if (!existsSync(binPath)) return ''
  const res = Bun.spawnSync([binPath, 'version'], { stdout: 'pipe', stderr: 'ignore', windowsHide: true })
  return res.exitCode === 0 ? res.stdout.toString('utf8').trim() : ''
}

if (installedVersion() !== VERSION) {
  const response = await fetch(`${BASE_URL}/${target.archive}`, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`failed to download ${target.archive}: HTTP ${String(response.status)}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== target.sha256) {
    throw new Error(`gitleaks checksum mismatch: expected ${target.sha256}, got ${actual}`)
  }
  const archivePath = join(dest, target.archive)
  await Bun.write(archivePath, bytes)
  const extractArgs = target.archive.endsWith('.zip')
    ? ['tar', '-xf', archivePath, '-C', dest, target.bin]
    : ['tar', '-xzf', archivePath, '-C', dest, target.bin]
  const extract = Bun.spawnSync(extractArgs, { stdout: 'inherit', stderr: 'inherit', windowsHide: true })
  if (extract.exitCode !== 0) throw new Error(`failed to extract ${target.archive}`)
  if (process.platform !== 'win32') chmodSync(binPath, 0o755)
}

if (installedVersion() !== VERSION) {
  throw new Error(`gitleaks version check failed at ${binPath}`)
}
appendFileSync(githubPath, `${dest}\n`)
