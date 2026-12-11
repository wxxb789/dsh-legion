import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { normalizeNewlines, runCommand } from '../lib/process.mjs'

const root = resolve(import.meta.dirname, '../..')
const baselinePath = join(import.meta.dirname, 'fixtures', 'tarball-baseline.json')

function tarballContents(output) {
  const lines = normalizeNewlines(output).split('\n')
  const start = lines.findIndex(line => line.trim() === 'Tarball Contents')
  const end = lines.findIndex((line, index) => index > start && line.trim() === 'Tarball Details')
  assert.notEqual(start, -1, 'pnpm pack --dry-run did not print a Tarball Contents section')
  assert.notEqual(end, -1, 'pnpm pack --dry-run did not print a Tarball Details section')
  return lines.slice(start + 1, end).map(line => line.trim()).filter(Boolean)
}

test('the published tarball excludes .harness and keeps the baseline inventory', async () => {
  const baseline = JSON.parse(await readFile(baselinePath, 'utf8'))
  const result = await runCommand({
    program: 'pnpm',
    args: ['--config.ignore-scripts=true', 'pack', '--dry-run'],
    cwd: root,
    timeoutMs: 180_000,
  })
  assert.equal(result.status, 0, normalizeNewlines(result.stderr))
  const published = tarballContents(result.stdout)
  assert.ok(published.length > 0, 'tarball inventory is empty')
  assert.deepEqual(published.filter(entry => entry === '.harness' || entry.startsWith('.harness/')), [])
  // `lib/` is build output; the baseline pins every non-build entry, including all published scripts.
  const shipped = published.filter(entry => !entry.startsWith('lib/'))
  assert.deepEqual([...shipped].sort(), [...baseline].sort())
  for (const entry of baseline.filter(file => file.startsWith('scripts/'))) {
    await access(join(root, entry))
  }
})
