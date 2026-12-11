import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'
import { eolViolations } from '../checks/eol.ts'
import { normalizeNewlines, runCommand } from '../lib/process.ts'

const checkPath = fileURLToPath(new URL('../checks/eol.ts', import.meta.url))

async function withTemporaryDirectory<T>(
  prefix: string,
  body: (directory: string) => T | Promise<T>,
): Promise<T> {
  const directory = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), prefix)))
  try {
    return await body(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function withTemporaryRepository<T>(
  body: (directory: string, git: (...args: string[]) => void) => Promise<T>,
): Promise<T> {
  return withTemporaryDirectory('dsh-legion-eol-', async directory => {
    // core.autocrlf=false keeps the fixture bytes in the index; the host default must not rewrite them.
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
        cwd: directory, shell: false, stdio: 'ignore',
      })
    }
    git('init', '--quiet')
    return body(directory, git)
  })
}

test('eolViolations flags only CRLF and mixed index entries', () => {
  const output = [
    'i/lf    w/lf    attr/                  \tREADME.md',
    'i/crlf  w/lf    attr/                  \tdocs/windows.md',
    'i/mixed w/mixed attr/                  \tsrc/mixed.ts',
    'i/none  w/none  attr/                  \tempty.txt',
    'i/-text w/-text attr/                  \tassets/logo.png',
    '',
  ].join('\n')
  assert.deepEqual(eolViolations(output), [
    { index: 'crlf', path: 'docs/windows.md' },
    { index: 'mixed', path: 'src/mixed.ts' },
  ])
})

test('the eol check passes on an LF index and fails on a CRLF index', async () => {
  await withTemporaryRepository(async (directory, git) => {
    writeFileSync(join(directory, 'lf.txt'), 'a\nb\n')
    git('add', 'lf.txt')
    const clean = await runCommand({ program: process.execPath, args: [checkPath], cwd: directory, timeoutMs: 60_000 })
    assert.equal(clean.status, 0, normalizeNewlines(clean.stderr))
    assert.match(normalizeNewlines(clean.stdout), /no tracked file stores CRLF or mixed/u)

    writeFileSync(join(directory, 'crlf.txt'), 'a\r\nb\r\n')
    git('add', 'crlf.txt')
    const dirty = await runCommand({ program: process.execPath, args: [checkPath], cwd: directory, timeoutMs: 60_000 })
    assert.equal(dirty.status, 1, normalizeNewlines(dirty.stdout))
    assert.match(normalizeNewlines(dirty.stderr), /i\/crlf\s+crlf\.txt/u)

    git('rm', '--cached', '--quiet', 'crlf.txt')
    const repaired = await runCommand({ program: process.execPath, args: [checkPath], cwd: directory, timeoutMs: 60_000 })
    assert.equal(repaired.status, 0, normalizeNewlines(repaired.stderr))
  })
})

test('the eol check fails closed outside a Git work tree', async () => {
  await withTemporaryDirectory('dsh-legion-eol-bare-', async directory => {
    const result = await runCommand({ program: process.execPath, args: [checkPath], cwd: directory, timeoutMs: 60_000 })
    assert.equal(result.status, 1)
    assert.match(normalizeNewlines(result.stderr), /git ls-files --eol exited/u)
  })
})
