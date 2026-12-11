import { readFileSync } from 'node:fs'
import { resolveNpmRegistry } from '../../scripts/registry-config.mjs'

const pnpmScript = (script, { args = [], timeoutMs } = {}) => () => ({
  program: 'pnpm',
  args: ['run', script, ...args],
  timeoutMs,
})

async function publishedPackageHasVersion(registry, packageName, version) {
  try {
    const response = await fetch(`${registry}/${encodeURIComponent(packageName)}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status === 404) return false
    if (!response.ok) return true
    const metadata = await response.json()
    return metadata?.versions?.[version] !== undefined
  } catch {
    return true
  }
}

async function profileInstall({ root, env }) {
  if (env.DSH_LEGION_SOURCE_INSTALL === '1') {
    return { skip: 'DSH source tarballs replaced registry edges; registry profile install is not applicable' }
  }
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  const registry = resolveNpmRegistry(root)
  if (!await publishedPackageHasVersion(registry, 'dsh-legion-receipts', manifest.version)) {
    return {
      skip: `dsh-legion-receipts@${manifest.version} is not published on ${registry}; run this after both packages publish`,
    }
  }
  return { program: 'pnpm', args: ['run', 'test:profile-install'], timeoutMs: 15 * 60 * 1000 }
}

function packedDelegation({ env }) {
  const directory = typeof env.DSH_LEGION_TARBALL_DIR === 'string' ? env.DSH_LEGION_TARBALL_DIR.trim() : ''
  return directory === ''
    ? { program: 'pnpm', args: ['run', 'test:packed-delegation'], timeoutMs: 20 * 60 * 1000 }
    : { program: 'pnpm', args: ['run', 'test:packed-delegation-supplied', '--', directory], timeoutMs: 20 * 60 * 1000 }
}

export const checks = [
  {
    id: 'harness-tests',
    title: 'Run the harness self-tests',
    groups: ['quality'],
    command: () => ({
      program: process.execPath,
      args: [
        '--test',
        '.harness/tests/runner.test.mjs',
        '.harness/tests/ci-parity.test.mjs',
        '.harness/tests/packaging.test.mjs',
      ],
      timeoutMs: 5 * 60 * 1000,
    }),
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
    id: 'pack-inventory',
    title: 'Verify the publishable tarball inventory',
    groups: ['quality'],
    command: pnpmScript('verify:pack'),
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

const idsFor = group => checks.filter(check => check.groups.includes(group)).map(check => check.id)

export const groups = {
  quality: idsFor('quality'),
  compat: idsFor('compat'),
  full: checks.map(check => check.id),
}

export const defaultGroup = 'quality'
export const ciGroups = ['quality', 'compat']

export const registry = {
  title: 'dsh-legion harness',
  checks,
  groups,
  defaultGroup,
  ciGroups,
}
