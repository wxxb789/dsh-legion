import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'
import { parsePackageManifest } from '../lib/runner.ts'
import { normalizeNewlines, runCommand } from '../lib/process.ts'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const baselinePath = fileURLToPath(new URL('./fixtures/tarball-baseline.json', import.meta.url))

/** pnpm prints POSIX separators on Linux and may print `./`; both must compare to one spelling. */
function normalizeEntry(entry: string): string {
  return entry.trim().replaceAll('\\', '/').replace(/^\.\//u, '')
}

function tarballContents(output: string): string[] {
  const lines = normalizeNewlines(output).split('\n')
  const start = lines.findIndex(line => line.trim() === 'Tarball Contents')
  const end = lines.findIndex((line, index) => index > start && line.trim() === 'Tarball Details')
  assert.notEqual(start, -1, 'pnpm pack --dry-run did not print a Tarball Contents section')
  assert.notEqual(end, -1, 'pnpm pack --dry-run did not print a Tarball Details section')
  return lines.slice(start + 1, end).map(normalizeEntry).filter(Boolean)
}

function baselineEntries(source: string): string[] {
  const value: unknown = JSON.parse(source)
  if (!Array.isArray(value)) throw new Error('tarball baseline must be an array')
  const entries: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') throw new Error('tarball baseline entries must be strings')
    entries.push(normalizeEntry(entry))
  }
  return entries
}

let tarball: Promise<string[]> | undefined

/** Pack once per test file: the inventory is the shared subject of both assertions. */
function publishedEntries(): Promise<string[]> {
  tarball ??= runCommand({
    program: 'pnpm',
    args: ['--config.ignore-scripts=true', 'pack', '--dry-run'],
    cwd: root,
    timeoutMs: 180_000,
  }).then(result => {
    assert.equal(result.status, 0, normalizeNewlines(result.stderr))
    return tarballContents(result.stdout)
  })
  return tarball
}

test('the published tarball excludes .harness and keeps the baseline inventory', async () => {
  const [baseline, published, companionResult] = await Promise.all([
    readFile(baselinePath, 'utf8').then(baselineEntries),
    publishedEntries(),
    runCommand({
      program: 'pnpm', args: ['--dir', 'packages/run-receipt-feed', '--config.ignore-scripts=true', 'pack', '--dry-run'], cwd: root, timeoutMs: 180_000,
    }),
  ])
  assert.ok(published.length > 0, 'tarball inventory is empty')
  assert.deepEqual(published.filter(entry => entry.split('/').includes('.harness')), [])
  // `lib/` is build output; the baseline pins every non-build entry, including all published scripts.
  assert.deepEqual(
    published.filter(entry => !entry.startsWith('lib/')).sort(),
    [...baseline].sort(),
  )
  assert.equal(companionResult.status, 0, normalizeNewlines(companionResult.stderr))
  assert.deepEqual(tarballContents(companionResult.stdout).filter(e => e.split('/').includes('.harness')), [])
}, 180_000)

test('every manifest-declared scripts file stays in the tarball', async () => {
  const manifest = parsePackageManifest(await readFile(join(root, 'package.json'), 'utf8'))
  const declared = manifest.files.filter(entry => entry.startsWith('scripts/')).map(normalizeEntry)
  assert.equal(declared.length, 22, 'the published scripts/ inventory is pinned by this test')
  const published = await publishedEntries()
  for (const file of declared) {
    assert.ok(published.includes(file), `${file} must stay in the published tarball`)
  }
})
