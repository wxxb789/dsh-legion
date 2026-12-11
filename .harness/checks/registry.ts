import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  readPackageManifest,
  type CheckContext,
  type CheckInvocation,
  type CommandInvocation,
  type HarnessRegistry,
  type RegistryCheck,
} from '../lib/runner.ts'
import { checkEol } from './eol.ts'
import { checkLockfiles } from './lockfile.ts'
import { checkSecrets } from './secrets.ts'

const pnpmScript = (
  script: string,
  options: { args?: readonly string[]; timeoutMs?: number } = {},
): (() => CommandInvocation) => {
  const args = ['run', script, ...(options.args ?? [])]
  const { timeoutMs } = options
  return timeoutMs === undefined
    ? () => ({ program: 'pnpm', args })
    : () => ({ program: 'pnpm', args, timeoutMs })
}

export type RegistryProbeResult =
  | { readonly state: 'published' }
  | { readonly state: 'missing' }
  | { readonly state: 'error'; readonly detail: string }

export function resolveNpmRegistry(root: string, env: NodeJS.ProcessEnv): string {
  let candidate = env.DSH_REGISTRY ?? env.NPM_CONFIG_REGISTRY ?? env.npm_config_registry
  if (candidate === undefined) {
    try {
      const npmrc = readFileSync(join(root, '.npmrc'), 'utf8')
      for (const line of npmrc.split(/\r?\n/u).reverse()) {
        const match = /^\s*registry\s*=\s*(.*?)\s*$/u.exec(line)
        if (match?.[1]) { candidate = match[1]; break }
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
  }
  if (candidate === undefined || candidate.trim() === '') {
    throw new Error('npm registry is not configured; set DSH_REGISTRY or add registry= to .npmrc')
  }
  const normalized = candidate.trim().replace(/\/+$/u, '')
  const url = new URL(normalized)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`npm registry must use http or https: ${JSON.stringify(candidate)}`)
  }
  return normalized
}

function publishedVersionExists(metadata: unknown, version: string): boolean {
  if (typeof metadata !== 'object' || metadata === null || !('versions' in metadata)) return false
  const { versions } = metadata
  return typeof versions === 'object' && versions !== null && Object.hasOwn(versions, version)
}

export type RegistryFetcher = (input: string, init?: RequestInit) => Promise<Response>

export async function probePublishedPackageVersion(
  registry: string,
  packageName: string,
  version: string,
  fetcher: RegistryFetcher = fetch,
): Promise<RegistryProbeResult> {
  let response: Response
  try {
    response = await fetcher(`${registry}/${encodeURIComponent(packageName)}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { state: 'error', detail: `registry request to ${registry} failed: ${reason}` }
  }
  if (response.status === 404) return { state: 'missing' }
  if (!response.ok) {
    return { state: 'error', detail: `registry ${registry} returned HTTP ${String(response.status)}` }
  }
  try {
    const metadata: unknown = await response.json()
    return publishedVersionExists(metadata, version) ? { state: 'published' } : { state: 'missing' }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { state: 'error', detail: `registry ${registry} returned invalid JSON: ${reason}` }
  }
}

export async function profileInstall(
  { root, env }: CheckContext,
  fetcher: RegistryFetcher = fetch,
): Promise<CheckInvocation> {
  if (env.DSH_LEGION_SOURCE_INSTALL === '1') {
    return { skip: 'DSH source tarballs replaced registry edges; registry profile install is not applicable' }
  }
  if (env.DSH_LEGION_OFFLINE === '1') {
    // Offline is a declared boundary, not proof the package is unpublished, so it never hides a real failure.
    return { boundary: 'DSH_LEGION_OFFLINE=1: the registry cannot be queried, so the published profile is unverified' }
  }
  const manifest = readPackageManifest(root)
  const registryUrl = resolveNpmRegistry(root, env)
  const probe = await probePublishedPackageVersion(registryUrl, 'dsh-legion-receipts', manifest.version, fetcher)
  if (probe.state === 'missing') {
    return {
      skip: `dsh-legion-receipts@${manifest.version} is not published on ${registryUrl}; publish both packages, then rerun`,
    }
  }
  if (probe.state === 'error') {
    return { status: 'FAIL', detail: probe.detail }
  }
  return { program: 'pnpm', args: ['run', 'test:profile-install'], timeoutMs: 15 * 60 * 1000 }
}

function packedDelegation({ env }: CheckContext): CommandInvocation {
  const directory = typeof env.DSH_LEGION_TARBALL_DIR === 'string' ? env.DSH_LEGION_TARBALL_DIR.trim() : ''
  return directory === ''
    ? { program: 'pnpm', args: ['run', 'test:packed-delegation'], timeoutMs: 20 * 60 * 1000 }
    : { program: 'pnpm', args: ['run', 'test:packed-delegation-supplied', '--', directory], timeoutMs: 20 * 60 * 1000 }
}

export const checks: readonly RegistryCheck[] = [
  {
    id: 'harness-tests',
    title: 'Run the harness self-tests',
    groups: ['quality'],
    command: () => ({
      program: process.execPath,
      args: ['test', '--concurrent', './.harness/tests'],
      timeoutMs: 5 * 60 * 1000,
    }),
  },
  {
    id: 'harness-typecheck',
    title: 'Type-check the harness sources',
    groups: ['quality'],
    command: pnpmScript('typecheck:harness', { timeoutMs: 5 * 60 * 1000 }),
  },
  {
    id: 'eol',
    title: 'Verify tracked text files store LF in the index',
    groups: ['quality'],
    command: ({ root }) => checkEol(root),
  },
  {
    id: 'lockfile-hygiene',
    title: 'Verify committed lockfiles have no corporate mirrors or SHA-1 hashes',
    groups: ['quality'],
    command: ({ root }) => checkLockfiles(root),
  },
  {
    id: 'secrets',
    title: 'Scan working tree for secrets with gitleaks',
    groups: ['quality'],
    optional: true,
    command: checkSecrets,
  },
  {
    id: 'typecheck',
    title: 'Type-check the host and client projects',
    groups: ['quality'],
    command: pnpmScript('typecheck'),
  },
  {
    id: 'build',
    title: 'Build the host and client bundles',
    groups: ['quality', 'compat'],
    command: pnpmScript('build'),
  },
  {
    id: 'composition',
    title: 'Run the built loader-smoke composition test',
    groups: ['quality'],
    command: pnpmScript('test:composition:built'),
  },
  {
    id: 'contract',
    title: 'Verify the public contract',
    groups: ['quality', 'compat'],
    command: pnpmScript('verify:contract'),
  },
  {
    id: 'journal-contract',
    title: 'Verify the journal contract',
    groups: ['quality', 'compat'],
    command: pnpmScript('verify:journal-contract'),
  },
  {
    id: 'unit',
    title: 'Run the unit test suite',
    groups: ['quality'],
    command: pnpmScript('test:unit'),
  },
  {
    id: 'reproducible-pack',
    title: 'Verify reproducible packing from a clean source copy',
    groups: ['quality'],
    command: pnpmScript('verify:reproducible-pack', { timeoutMs: 15 * 60 * 1000 }),
  },
  {
    id: 'profile-install',
    title: 'Install the packed profile from the registry',
    groups: ['quality'],
    optional: true,
    command: profileInstall,
  },
  {
    id: 'recovery',
    title: 'Run the durable recovery tests',
    groups: ['compat'],
    command: pnpmScript('test:recovery'),
  },
  {
    id: 'packed-delegation',
    title: 'Run packed delegation against the DSH compatibility channel',
    groups: ['compat'],
    command: packedDelegation,
  },
  {
    // Recorded as full-only so the local superset never drops the benchmark silently.
    id: 'benchmark-protocol',
    title: 'Run the protocol benchmark',
    groups: ['full'],
    command: pnpmScript('benchmark:protocol'),
  },
]

const idsFor = (group: string): string[] =>
  checks.filter(check => check.groups.includes(group)).map(check => check.id)

export const groups: Readonly<Record<string, readonly string[]>> = {
  quality: idsFor('quality'),
  compat: idsFor('compat'),
  full: checks.map(check => check.id),
}

export const defaultGroup = 'quality'
export const ciGroups: readonly string[] = ['quality', 'compat']

export const registry: HarnessRegistry = {
  title: 'dsh-legion harness',
  checks,
  groups,
  defaultGroup,
  ciGroups,
}
