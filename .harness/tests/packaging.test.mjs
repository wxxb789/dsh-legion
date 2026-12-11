import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { normalizeNewlines, runCommand } from '../lib/process.mjs'

const root = resolve(import.meta.dirname, '../..')
const baselinePath = join(import.meta.dirname, 'fixtures', 'tarball-baseline.json')

/** pnpm prints POSIX separators on Linux and may print `./`; both must compare to one spelling. */
function normalizeEntry(entry) {
  return entry.trim().replaceAll('\\', '/').replace(/^\.\//u, '')
}

function tarballContents(output) {
  const lines = normalizeNewlines(output).split('\n')
  const start = lines.findIndex(line => line.trim() === 'Tarball Contents')
  const end = lines.findIndex((line, index) => index > start && line.trim() === 'Tarball Details')
  assert.notEqual(start, -1, 'pnpm pack --dry-run did not print a Tarball Contents section')
  assert.notEqual(end, -1, 'pnpm pack --dry-run did not print a Tarball Details section')
  return lines.slice(start + 1, end).map(normalizeEntry).filter(Boolean)
}

let tarball
/** Pack once per test file: the inventory is the shared subject of both assertions. */
function publishedEntries() {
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
  const baseline = JSON.parse(await readFile(baselinePath, 'utf8')).map(normalizeEntry)
  const published = await publishedEntries()
  assert.ok(published.length > 0, 'tarball inventory is empty')
  assert.deepEqual(published.filter(entry => entry.split('/').includes('.harness')), [])
  // `lib/` is build output; the baseline pins every non-build entry, including all published scripts.
  assert.deepEqual(
    published.filter(entry => !entry.startsWith('lib/')).sort(),
    [...baseline].sort(),
  )
})

test('every manifest-declared scripts file stays in the tarball', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const declared = manifest.files.filter(entry => entry.startsWith('scripts/')).map(normalizeEntry)
  assert.equal(declared.length, 22, 'the published scripts/ inventory is pinned by this test')
  const published = await publishedEntries()
  for (const file of declared) {
    assert.ok(published.includes(file), `${file} must stay in the published tarball`)
  }
})
