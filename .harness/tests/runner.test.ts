import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'
import { probePublishedPackageVersion, profileInstall, registry } from '../checks/registry.ts'
import { checkLockfiles, lockfileViolations } from '../checks/lockfile.ts'
import { checkSecrets } from '../checks/secrets.ts'
import { runCommand } from '../lib/process.ts'
import {
  parseArguments,
  runHarness,
  type CheckInvocation,
  type CheckResult,
  type HarnessCheck,
  type HarnessOutcome,
  type HarnessRegistry,
  type WritableSink,
} from '../lib/runner.ts'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const entrypoint = join(root, '.harness', 'check.ts')
const fixtureCli = fileURLToPath(new URL('./fixtures/cli.ts', import.meta.url))

interface Collector extends WritableSink {
  text: string
}

function collector(): Collector {
  return { text: '', write(chunk: string) { this.text += chunk; return true } }
}

function fixtureRegistry(checks: readonly HarnessCheck[]): HarnessRegistry {
  return {
    title: 'fixture harness',
    checks,
    groups: { fixture: checks.map(check => check.id) },
    defaultGroup: 'fixture',
    ciGroups: [],
  }
}

function nodeCommand(source: string): () => CheckInvocation {
  return () => ({ program: process.execPath, args: ['-e', source] })
}

type FixtureOutcome = HarnessOutcome & { readonly stdout: string; readonly stderr: string }

async function runFixture(checks: readonly HarnessCheck[], argv: readonly string[] = []): Promise<FixtureOutcome> {
  const stdout = collector()
  const stderr = collector()
  const outcome = await runHarness({ registry: fixtureRegistry(checks), root, argv, stdout, stderr })
  return { ...outcome, stdout: stdout.text, stderr: stderr.text }
}

function singleResult(outcome: HarnessOutcome): CheckResult {
  const [result] = outcome.results
  assert.ok(result !== undefined, 'expected exactly one check result')
  return result
}

interface JsonCheckPayload {
  readonly id: string
  readonly status: string
  readonly detail: string
  readonly ms: number
}

interface JsonPayload {
  readonly schema_version: number
  readonly ok: boolean
  readonly partial: readonly string[]
  readonly checks: readonly JsonCheckPayload[]
}

function parseJsonPayload(text: string): JsonPayload {
  const value: unknown = JSON.parse(text)
  assert.ok(typeof value === 'object' && value !== null, 'harness JSON must be an object')
  const payload = value as Partial<JsonPayload>
  assert.ok(Array.isArray(payload.checks), 'harness JSON must include a checks array')
  return payload as JsonPayload
}

test('registry keeps CI groups separate from the full-only benchmark', () => {
  assert.equal(registry.defaultGroup, 'quality')
  assert.deepEqual(registry.ciGroups, ['quality', 'compat'])
  assert.ok(registry.groups.quality?.includes('typecheck'))
  assert.ok(registry.groups.compat?.includes('packed-delegation'))
  assert.ok(!registry.groups.quality?.includes('benchmark-protocol'))
  assert.ok(!registry.groups.compat?.includes('benchmark-protocol'))
  assert.ok(registry.groups.full?.includes('benchmark-protocol'))
  assert.equal(registry.groups.full?.length, registry.checks.length)
})

test('--list resolves the repository from the root, a subdirectory, and $TEMP', async () => {
  const tempRoot = realpathSync.native(tmpdir())
  const temporary = realpathSync.native(mkdtempSync(join(tempRoot, 'dsh-legion-harness-cwd-')))
  try {
    for (const cwd of [root, join(root, 'docs'), temporary]) {
      const result = await runCommand({
        program: process.execPath, args: [entrypoint, '--list'], cwd, timeoutMs: 60_000,
      })
      assert.equal(result.status, 0, `${cwd}: ${result.stderr}`)
      assert.match(result.stdout, /quality \(default\)/u)
      assert.match(result.stdout, /compat\n/u)
      assert.match(result.stdout, /benchmark-protocol/u)
      assert.match(result.stdout, /\beol\b/u)
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('unknown groups and flags exit 2 with usage', async () => {
  for (const argv of [['--group', 'nope'], ['--wat'], ['--group']]) {
    const result = await runCommand({
      program: process.execPath, args: [entrypoint, ...argv], cwd: root, timeoutMs: 60_000,
    })
    assert.equal(result.status, 2, `${argv.join(' ')}: ${result.stderr}`)
    assert.match(result.stderr, /usage: bun run \.harness\/check\.ts/u)
  }
})

test('conflicting and repeated flags exit 2 with usage', async () => {
  const cases = [
    ['--list', '--group', 'compat'],
    ['--list', '--json'],
    ['--group', 'quality', '--group', 'compat'],
    ['--group=quality', '--group', 'compat'],
  ]
  for (const argv of cases) {
    const result = await runCommand({
      program: process.execPath, args: [entrypoint, ...argv], cwd: root, timeoutMs: 60_000,
    })
    assert.equal(result.status, 2, `${argv.join(' ')}: ${result.stderr}`)
    assert.match(result.stderr, /usage: bun run \.harness\/check\.ts/u)
  }
})

test('parseArguments rejects conflicting flags before resolving the group', () => {
  assert.throws(() => parseArguments(['--list', '--group', 'nope'], registry), /--list cannot be combined with --group/u)
  assert.throws(() => parseArguments(['--list', '--json'], registry), /--list cannot be combined with --json/u)
  assert.throws(() => parseArguments(['--group', 'quality', '--group=compat'], registry), /--group may be given only once/u)
  assert.deepEqual(parseArguments(['--group', 'compat'], registry), { group: 'compat', json: false, list: false })
  assert.deepEqual(parseArguments(['--json'], registry), { group: 'quality', json: true, list: false })
})

test('profile-install declares offline as a boundary, never a silent skip', async () => {
  const check = registry.checks.find(candidate => candidate.id === 'profile-install')
  assert.ok(check !== undefined, 'profile-install must stay registered')
  assert.equal(check.optional, true)
  const offline = await check.command({ root, env: { DSH_LEGION_OFFLINE: '1' } })
  assert.ok('boundary' in offline, 'offline must not be reported as a skip')
  assert.match(offline.boundary, /registry cannot be queried/u)
  const sourceInstall = await check.command({ root, env: { DSH_LEGION_SOURCE_INSTALL: '1' } })
  assert.ok('skip' in sourceInstall, 'a source install must skip the registry profile install')
  assert.match(sourceInstall.skip, /not applicable/u)
})

test('probePublishedPackageVersion classifies 404, HTTP errors, invalid JSON, and network errors', async () => {
  const ok = await probePublishedPackageVersion('https://registry.example', 'pkg', '1.0.0', async () =>
    new Response(JSON.stringify({ versions: { '1.0.0': {} } }), { status: 200 }))
  assert.deepEqual(ok, { state: 'published' })

  const missing404 = await probePublishedPackageVersion('https://registry.example', 'pkg', '1.0.0', async () =>
    new Response('not found', { status: 404 }))
  assert.deepEqual(missing404, { state: 'missing' })

  const http503 = await probePublishedPackageVersion('https://registry.example', 'pkg', '1.0.0', async () =>
    new Response('unavailable', { status: 503 }))
  assert.equal(http503.state, 'error')

  const badJson = await probePublishedPackageVersion('https://registry.example', 'pkg', '1.0.0', async () =>
    new Response('{not-json', { status: 200 }))
  assert.equal(badJson.state, 'error')

  const netErr = await probePublishedPackageVersion('https://registry.example', 'pkg', '1.0.0', async () => {
    throw new Error('ECONNRESET')
  })
  assert.equal(netErr.state, 'error')

  const failedInvocation = await profileInstall(
    { root, env: { DSH_REGISTRY: 'https://registry.example' } },
    async () => { throw new Error('ECONNRESET') },
  )
  assert.ok('status' in failedInvocation && failedInvocation.status === 'FAIL')
})

test('lockfile hygiene rejects corporate mirrors, non-npmjs tarballs, and sha1 hashes', () => {
  assert.equal(checkLockfiles(root).status, 'PASS')
  const sample = [
    '  tarball: https://pkgs.dev.azure.com/org/_packaging/feed/npm/a.tgz',
    '  tarball: https://evil.visualstudio.com/a.tgz',
    '  tarball: https://dev.azure.com/org/a.tgz',
    '  tarball: https://packagefeedproxy.internal/a.tgz',
    '  integrity: sha1-tbcaJaTRavokglkt36YvzMYLx9E=',
  ].join('\n')
  const violations = lockfileViolations('pnpm-lock.yaml', sample)
  assert.ok(violations.some(v => v.includes('pkgs.dev.azure.com')))
  assert.ok(violations.some(v => v.includes('visualstudio.com')))
  assert.ok(violations.some(v => v.includes('dev.azure.com')))
  assert.ok(violations.some(v => v.includes('packagefeedproxy')))
  assert.ok(violations.some(v => v.includes('sha1-')))
})

test('secrets check skips locally when gitleaks is absent and fails when CI=true', async () => {
  const localResult = await checkSecrets({ root, env: { PATH: '' } })
  assert.ok('skip' in localResult)
  const ciResult = await checkSecrets({ root, env: { PATH: '', CI: 'true' } })
  assert.ok('status' in ciResult && ciResult.status === 'FAIL')
})

test('--json emits the pinned schema and a failing exit code', async () => {
  const result = await runCommand({
    program: process.execPath,
    args: [fixtureCli, '--json'],
    cwd: root,
    env: { ...process.env, HARNESS_FIXTURE: 'fail' },
    timeoutMs: 60_000,
  })
  assert.equal(result.status, 1, result.stderr)
  const payload = parseJsonPayload(result.stdout)
  assert.deepEqual(Object.keys(payload).sort(), ['checks', 'ok', 'partial', 'schema_version'])
  assert.equal(payload.schema_version, 1)
  assert.equal(payload.ok, false)
  assert.deepEqual(payload.partial, [])
  assert.equal(payload.checks.length, 1)
  const [first] = payload.checks
  assert.ok(first !== undefined, 'expected one check in the JSON payload')
  assert.deepEqual(Object.keys(first).sort(), ['detail', 'id', 'ms', 'status'])
  assert.equal(first.status, 'FAIL')
  assert.equal(typeof first.ms, 'number')
})

test('an optional skip reports a partial pass', async () => {
  const outcome = await runFixture([
    { id: 'fixture-pass', title: 'fixture pass', command: nodeCommand('process.exit(0)') },
    { id: 'optional-skip', title: 'fixture optional skip', optional: true, command: () => ({ skip: 'tool not installed' }) },
  ])
  assert.equal(outcome.code, 0)
  assert.deepEqual(outcome.partial, ['optional-skip'])
  assert.match(outcome.stdout, /GATE: PASS \(partial: optional-skip\)/u)
})

test('a required skip fails closed', async () => {
  const outcome = await runFixture([
    { id: 'required-skip', title: 'fixture required skip', command: () => ({ skip: 'tool not installed' }) },
  ])
  assert.equal(outcome.code, 1)
  assert.equal(singleResult(outcome).status, 'FAIL')
  assert.match(outcome.stdout, /required check returned SKIP/u)
  assert.match(outcome.stdout, /GATE: FAIL/u)
})

test('an optional boundary is disclosed as partial and a required boundary fails', async () => {
  const optional = await runFixture([
    { id: 'fixture-pass', title: 'fixture pass', command: nodeCommand('process.exit(0)') },
    { id: 'boundary', title: 'fixture boundary', optional: true, command: () => ({ boundary: 'Linux-only proof' }) },
  ])
  assert.equal(optional.code, 0)
  assert.deepEqual(optional.partial, ['boundary'])
  assert.match(optional.stdout, /GATE: PASS \(partial: boundary\)/u)

  const required = await runFixture([
    { id: 'boundary', title: 'fixture boundary', command: () => ({ boundary: 'Linux-only proof' }) },
  ])
  assert.equal(required.code, 1)
  assert.equal(singleResult(required).status, 'FAIL')
  assert.match(required.stdout, /required check returned BOUNDARY/u)
})

test('zero executed checks fail the gate', async () => {
  const outcome = await runFixture([
    { id: 'optional-skip', title: 'fixture optional skip', optional: true, command: () => ({ skip: 'tool not installed' }) },
  ])
  assert.equal(outcome.code, 1)
  assert.match(outcome.stdout, /zero checks executed/u)
  assert.match(outcome.stdout, /GATE: FAIL/u)
})

test('a failing command is a must-fail negative fixture', async () => {
  const outcome = await runFixture([
    {
      id: 'negative',
      title: 'fixture must fail',
      command: nodeCommand("process.stderr.write('invariant violated\\n'); process.exit(3)"),
    },
  ])
  assert.equal(outcome.code, 1)
  assert.equal(singleResult(outcome).status, 'FAIL')
  assert.match(singleResult(outcome).detail, /exit 3/u)
  assert.match(outcome.stdout, /invariant violated/u)
})

test('a hung check is killed at its deadline', async () => {
  const startedAt = Date.now()
  const outcome = await runFixture([
    {
      id: 'hung',
      title: 'fixture hung',
      command: () => ({ program: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], timeoutMs: 500 }),
    },
  ])
  assert.equal(outcome.code, 1)
  assert.equal(singleResult(outcome).status, 'FAIL')
  assert.match(singleResult(outcome).detail, /timed out/u)
  assert.ok(Date.now() - startedAt < 15_000)
})

test('failure output is bounded', async () => {
  const outcome = await runFixture([
    {
      id: 'noisy',
      title: 'fixture noisy',
      command: nodeCommand("for (let index = 0; index < 200; index += 1) process.stderr.write(`line ${index}\\n`); process.exit(1)"),
    },
  ])
  assert.equal(outcome.code, 1)
  assert.match(outcome.stdout, /\[output truncated\]/u)
  assert.ok(outcome.stdout.split('\n').length < 80)
})
