import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'bun:test'
import {
  findExecutable, isDirectRun, normalizeNewlines, resolveInvocation, runCommand,
} from '../lib/process.ts'

const METACHARACTERS = ['&', '|', '<', '>', '^', '%', '!', '"', '(', ')', '\r', '\n', '\0']

async function withTemporaryDirectory<T>(body: (directory: string) => T | Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-legion-process-'))
  try {
    return await body(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

function writeWindowsFixtures(directory: string): void {
  // Lowercase names match a lowercase PATHEXT, so the fixtures also resolve on case-sensitive Linux CI.
  writeFileSync(join(directory, 'tool'), '#!/bin/sh\nexit 0\n')
  writeFileSync(join(directory, 'tool.cmd'), '@echo off\r\nexit /b 0\r\n')
  writeFileSync(join(directory, 'tool.exe'), 'MZ')
}

test('findExecutable probes PATHEXT only, so a bare POSIX shim never wins', async () => {
  await withTemporaryDirectory(directory => {
    writeWindowsFixtures(directory)
    assert.equal(
      findExecutable('tool', { PATH: directory, PATHEXT: '.cmd;.exe' }, 'win32'),
      join(directory, 'tool.cmd'),
    )
    assert.equal(
      findExecutable('tool', { PATH: directory, PATHEXT: '.exe' }, 'win32'),
      join(directory, 'tool.exe'),
    )
    assert.equal(
      findExecutable('tool', { PATH: directory, PATHEXT: '.COM' }, 'win32'),
      undefined,
      'an extensionless file must never resolve as a Windows command',
    )
  })
})

test('findExecutable honours a custom env instead of process.env', async () => {
  await withTemporaryDirectory(directory => {
    writeWindowsFixtures(directory)
    assert.equal(findExecutable('tool', {}, 'win32'), undefined)
    assert.equal(findExecutable('tool', { PATH: '' }, 'win32'), undefined)
    assert.equal(findExecutable('tool.none', { PATH: directory }, 'win32'), undefined)
  })
})

test('findExecutable reads Windows PATH and PATHEXT case-insensitively', async () => {
  await withTemporaryDirectory(directory => {
    writeWindowsFixtures(directory)
    assert.equal(findExecutable('tool', { Path: directory, PathExt: '.cmd' }, 'win32'), join(directory, 'tool.cmd'))
    assert.equal(
      findExecutable('tool', { Path: directory, PathExt: '.cmd' }, 'linux'),
      undefined,
      'only Windows lowercases environment keys',
    )
  })
})

test('findExecutable strips surrounding quotes and skips empty PATH entries', async () => {
  await withTemporaryDirectory(directory => {
    writeWindowsFixtures(directory)
    const quoted = `;"${directory}"`
    assert.equal(findExecutable('tool', { PATH: quoted, PATHEXT: '.cmd' }, 'win32'), join(directory, 'tool.cmd'))
    assert.equal(
      findExecutable('tool', { PATH: `  "${directory}"  `, PATHEXT: '.cmd' }, 'win32'),
      join(directory, 'tool.cmd'),
    )
    assert.equal(
      findExecutable('tool', { PATH: `"${directory}";${directory}`, PATHEXT: '.exe' }, 'win32'),
      join(directory, 'tool.exe'),
    )
  })
})

test('an explicit Windows extension is probed literally', async () => {
  await withTemporaryDirectory(directory => {
    writeWindowsFixtures(directory)
    assert.equal(
      findExecutable('tool.cmd', { PATH: directory, PATHEXT: '.exe' }, 'win32'),
      join(directory, 'tool.cmd'),
    )
  })
})

test('a batch program launches through an explicit cmd.exe command line', () => {
  assert.deepEqual(
    resolveInvocation('C:\\tools\\pnpm.cmd', ['run', 'build'], { ComSpec: 'C:\\Windows\\system32\\cmd.exe' }, 'win32'),
    {
      command: 'C:\\Windows\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\tools\\pnpm.cmd" "run" "build""'],
      verbatim: true,
    },
  )
  assert.deepEqual(resolveInvocation('C:\\tools\\a.BAT', ['x'], {}, 'win32'), {
    command: 'cmd.exe',
    args: ['/d', '/s', '/c', '""C:\\tools\\a.BAT" "x""'],
    verbatim: true,
  })
  assert.equal(
    resolveInvocation('C:\\tools\\a.bat', [], { COMSPEC: 'D:\\bin\\cmd.exe' }, 'win32').command,
    'D:\\bin\\cmd.exe',
  )
})

test('batch launches fail closed on cmd.exe metacharacters', () => {
  for (const metacharacter of METACHARACTERS) {
    assert.throws(
      () => resolveInvocation('C:\\tools\\a.cmd', ['safe', `a${metacharacter}b`], {}, 'win32'),
      /refusing to launch .* through cmd\.exe: unsafe metacharacter/u,
      `metacharacter ${JSON.stringify(metacharacter)} must be rejected`,
    )
  }
  assert.throws(
    () => resolveInvocation('C:\\tools\\a.cmd', ['a & echo INJECTED'], {}, 'win32'),
    /unsafe metacharacter in argument "a & echo INJECTED"/u,
  )
  assert.throws(
    () => resolveInvocation('C:\\tools\\a"b.cmd', ['safe'], {}, 'win32'),
    /the program path is not shell-safe/u,
  )
  assert.doesNotThrow(() => resolveInvocation('C:\\tools\\a.cmd', ['run', 'build', '--filter=core'], {}, 'win32'))
})

test('non-Windows launches keep argv untouched', () => {
  assert.deepEqual(resolveInvocation('a.cmd', ['a & b'], { PATH: '' }, 'linux'), {
    command: 'a.cmd',
    args: ['a & b'],
  })
})

test('resolveInvocation propagates a custom env into PATH and native resolution', async () => {
  await withTemporaryDirectory(directory => {
    writeWindowsFixtures(directory)
    const tool = join(directory, 'tool.cmd')
    assert.deepEqual(resolveInvocation('tool', ['status'], { PATH: `"${directory}"`, PATHEXT: '.cmd' }, 'win32'), {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', `""${tool}" "status""`],
      verbatim: true,
    })
    assert.deepEqual(
      resolveInvocation('pnpm', ['run', 'build'], {
        npm_execpath: 'C:\\pnpm\\bin\\pnpm.cjs',
        npm_node_execpath: 'C:\\node\\node.exe',
      }, 'win32'),
      { command: 'C:\\node\\node.exe', args: ['C:\\pnpm\\bin\\pnpm.cjs', 'run', 'build'] },
    )
  })
})

const windowsTest = process.platform === 'win32' ? test : test.skip

windowsTest('a safe .cmd fixture executes end to end', async () => {
  await withTemporaryDirectory(async directory => {
    const script = join(directory, 'echo-args.cmd')
    writeFileSync(script, '@echo off\r\necho ARGS:%*\r\n')
    const result = await runCommand({ program: script, args: ['safe', 'value'], cwd: directory, timeoutMs: 60_000 })
    assert.equal(result.status, 0, normalizeNewlines(result.stderr))
    // cmd.exe receives one quoted argv value per argument, so %* echoes them quoted.
    assert.match(normalizeNewlines(result.stdout), /ARGS:"safe" "value"/u)
    await assert.rejects(
      runCommand({ program: script, args: ['a & echo INJECTED'], cwd: directory, timeoutMs: 60_000 }),
      /refusing to launch .* through cmd\.exe/u,
    )
  })
})

test('isDirectRun canonicalizes the entry path and the module URL', async () => {
  await withTemporaryDirectory(async directory => {
    const entry = join(directory, 'entry.mjs')
    writeFileSync(entry, '')
    const selfUrl = pathToFileURL(entry).href
    assert.equal(isDirectRun(selfUrl, [process.execPath, entry]), true)
    assert.equal(isDirectRun(selfUrl, [process.execPath, `${directory}/./entry.mjs`]), true)
    assert.equal(isDirectRun(selfUrl, [process.execPath, join(directory, 'other.mjs')]), false)
    assert.equal(isDirectRun(selfUrl, [process.execPath]), false)
    const link = join(directory, 'link')
    symlinkSync(directory, link, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(
      isDirectRun(pathToFileURL(join(link, 'entry.mjs')).href, [process.execPath, entry]),
      true,
      'a junction or symlink must compare equal to its target',
    )
  })
})
