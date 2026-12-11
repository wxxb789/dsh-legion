import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'
import { analyzeEolOutput, checkEol } from '../checks/eol.ts'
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

test('analyzeEolOutput counts files and flags only CRLF and mixed index entries', () => {
  const output = [
    'i/lf    w/lf    attr/                  \tREADME.md',
    'i/crlf  w/lf    attr/                  \tdocs/windows.md',
    'i/mixed w/mixed attr/                  \tsrc/mixed.ts',
    'i/none  w/none  attr/                  \tempty.txt',
    'i/-text w/-text attr/                  \tassets/logo.png',
    '',
  ].join('\n')
  assert.deepEqual(analyzeEolOutput(output), {
    total: 5,
    violations: [
      { index: 'crlf', path: 'docs/windows.md' },
      { index: 'mixed', path: 'src/mixed.ts' },
    ],
  })
  assert.deepEqual(analyzeEolOutput(''), { total: 0, violations: [] })
})

test('checkEol fails closed on 0 tracked files, passes on LF, and fails on CRLF', async () => {
  await withTemporaryRepository(async (directory, git) => {
    const empty = await checkEol(directory)
    assert.equal(empty.status, 'FAIL')
    assert.match(empty.detail, /0 tracked files/u)

    writeFileSync(join(directory, 'lf.txt'), 'a\nb\n')
    git('add', 'lf.txt')
    const clean = await checkEol(directory)
    assert.equal(clean.status, 'PASS', clean.detail)
    assert.match(clean.detail, /1 tracked files, all LF/u)

    writeFileSync(join(directory, 'crlf.txt'), 'a\r\nb\r\n')
    git('add', 'crlf.txt')
    const dirty = await checkEol(directory)
    assert.equal(dirty.status, 'FAIL')
    assert.match(dirty.output ?? '', /i\/crlf\s+crlf\.txt/u)

    git('rm', '--cached', '--quiet', 'crlf.txt')
    const repaired = await checkEol(directory)
    assert.equal(repaired.status, 'PASS', repaired.detail)
  })
})

test('direct invocation resolves repo root from import.meta.url even from $TEMP', async () => {
  await withTemporaryDirectory('dsh-legion-eol-bare-', async directory => {
    const outside = await checkEol(directory)
    assert.equal(outside.status, 'FAIL')
    assert.match(outside.detail, /git ls-files --eol exited/u)

    const result = await runCommand({ program: process.execPath, args: [checkPath], cwd: directory, timeoutMs: 60_000 })
    assert.equal(result.status, 0, normalizeNewlines(result.stderr))
    assert.match(normalizeNewlines(result.stdout), /tracked files, all LF/u)
  })
})
