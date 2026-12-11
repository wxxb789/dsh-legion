import { spawn, spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveNativeInvocation } from '../../scripts/native-command.mjs'

const MAX_CAPTURE_BYTES = 256 * 1024
const CLOSE_GRACE_MS = 2_000
// cmd.exe re-parses its command line, so every argv value that reaches it must be inert.
const CMD_ARGUMENT_UNSAFE = /[&|<>^%!"()\r\n\0]/u
const CMD_PROGRAM_UNSAFE = /["\r\n\0]/u

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

export function normalizeNewlines(text) {
  return text.replace(/\r\n?/gu, '\n')
}

function environmentValue(environment, key, platform = process.platform) {
  if (environment[key] !== undefined) return environment[key]
  if (platform !== 'win32') return undefined
  const wanted = key.toLowerCase()
  for (const [name, value] of Object.entries(environment)) {
    if (name.toLowerCase() === wanted && value !== undefined) return value
  }
  return undefined
}

function withoutSurroundingQuotes(value) {
  const trimmed = value.trim()
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1)
    : trimmed
}

/**
 * Windows resolves a bare name through PATHEXT only, so an extensionless POSIX shim
 * sitting next to `tool.CMD` can never win. A name that already carries an extension is
 * probed literally.
 */
function executableNames(name, environment, platform) {
  if (platform !== 'win32') return [name]
  const extensions = environmentValue(environment, 'PATHEXT', platform) ?? '.COM;.EXE;.BAT;.CMD'
  return extensions
    .split(';')
    .map(extension => extension.trim())
    .filter(Boolean)
    .map(extension => (extension.startsWith('.') ? extension : `.${extension}`))
    .map(extension => `${name}${extension}`)
}

/** Resolve an executable through PATH and PATHEXT without a shell. */
export function findExecutable(name, environment = process.env, platform = process.platform) {
  if (isAbsolute(name)) {
    try {
      return statSync(name).isFile() ? name : undefined
    } catch {
      return undefined
    }
  }
  const pathValue = environmentValue(environment, 'PATH', platform) ?? ''
  const hasExtension = /\.[^.\\/]+$/u.test(name)
  const candidates = hasExtension ? [name] : executableNames(name, environment, platform)
  for (const entry of pathValue.split(platform === 'win32' ? ';' : ':')) {
    const directory = withoutSurroundingQuotes(entry)
    if (directory === '') continue
    for (const candidate of candidates) {
      const fullPath = join(directory, candidate)
      try {
        if (statSync(fullPath).isFile()) return fullPath
      } catch {
        // Keep searching the remaining PATH entries.
      }
    }
  }
  return undefined
}

function isBatchFile(path) {
  return /\.(?:cmd|bat)$/iu.test(path)
}

function batchInvocation(command, args, environment, platform) {
  if (CMD_PROGRAM_UNSAFE.test(command)) {
    throw new Error(`refusing to launch ${JSON.stringify(command)} through cmd.exe: the program path is not shell-safe`)
  }
  for (const argument of args) {
    if (CMD_ARGUMENT_UNSAFE.test(argument)) {
      throw new Error(
        `refusing to launch ${command} through cmd.exe: unsafe metacharacter in argument ${JSON.stringify(argument)}`,
      )
    }
  }
  const shell = environmentValue(environment, 'ComSpec', platform) ?? 'cmd.exe'
  const line = [command, ...args].map(value => `"${value}"`).join(' ')
  return { command: shell, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
}

export function resolveInvocation(program, args, environment = process.env, platform = process.platform) {
  if (program === 'pnpm') {
    const invocation = resolveNativeInvocation('pnpm', [...args], {
      env: environment,
      platform,
      findExecutable: name => findExecutable(name, environment, platform),
    })
    if (invocation.command !== 'pnpm') return { ...invocation, args: [...invocation.args] }
    const executable = findExecutable('pnpm', environment, platform)
    if (executable === undefined) throw new Error('pnpm was not found on PATH')
    return platform === 'win32' && isBatchFile(executable)
      ? batchInvocation(executable, invocation.args, environment, platform)
      : { command: executable, args: [...invocation.args] }
  }
  const resolved = isAbsolute(program) ? program : findExecutable(program, environment, platform) ?? program
  return platform === 'win32' && isBatchFile(resolved)
    ? batchInvocation(resolved, args, environment, platform)
    : { command: resolved, args: [...args] }
}

function canonicalPath(path) {
  try {
    return realpathSync.native(resolve(path))
  } catch {
    return resolve(path)
  }
}

export function isDirectRun(importMetaUrl, argv = process.argv) {
  const entry = argv[1]
  if (entry === undefined) return false
  const self = canonicalPath(fileURLToPath(importMetaUrl))
  const target = canonicalPath(entry)
  return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target
}

function readBounded(path) {
  try {
    const { size } = statSync(path)
    const buffer = Buffer.alloc(Math.min(size, MAX_CAPTURE_BYTES))
    const descriptor = openSync(path, 'r')
    try {
      readSync(descriptor, buffer, 0, buffer.length, 0)
    } finally {
      closeSync(descriptor)
    }
    const text = normalizeNewlines(buffer.toString('utf8'))
    return size > buffer.length ? `${text}\n[output truncated at ${MAX_CAPTURE_BYTES} bytes]` : text
  } catch {
    return ''
  }
}

function killProcessTree(child) {
  if (child.pid === undefined) return
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      shell: false, stdio: 'ignore', windowsHide: true,
    })
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      // The child already exited or was not started as a process-group leader.
    }
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // The child already exited.
  }
}

const delay = milliseconds => new Promise(resolvePromise => { setTimeout(resolvePromise, milliseconds) })

/**
 * Run one argv-array command with captured stdio and a hard deadline.
 * Stdio goes to files, not pipes, so a grandchild cannot keep the runner blocked.
 */
export async function runCommand({
  program, args = [], cwd, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env,
}) {
  const invocation = resolveInvocation(program, args, env)
  const captureRoot = mkdtempSync(join(realpathSync.native(tmpdir()), 'dsh-legion-harness-'))
  const stdoutPath = join(captureRoot, 'stdout.log')
  const stderrPath = join(captureRoot, 'stderr.log')
  const stdoutDescriptor = openSync(stdoutPath, 'w')
  const stderrDescriptor = openSync(stderrPath, 'w')
  const startedAt = Date.now()
  let child
  try {
    child = spawn(invocation.command, invocation.args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: invocation.verbatim === true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', stdoutDescriptor, stderrDescriptor],
    })
  } finally {
    closeSync(stdoutDescriptor)
    closeSync(stderrDescriptor)
  }

  const completion = new Promise(resolvePromise => {
    child.once('error', error => { resolvePromise({ error }) })
    child.once('close', (status, signal) => { resolvePromise({ status, signal }) })
  })

  let timedOut = false
  let outcome
  if (timeoutMs > 0) {
    let timer
    const deadline = new Promise(resolvePromise => {
      timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
        resolvePromise({ status: null, signal: 'SIGKILL' })
      }, timeoutMs)
    })
    outcome = await Promise.race([completion, deadline])
    clearTimeout(timer)
    if (timedOut) await Promise.race([completion, delay(CLOSE_GRACE_MS)])
  } else {
    outcome = await completion
  }

  const stdout = readBounded(stdoutPath)
  const stderr = readBounded(stderrPath)
  try {
    rmSync(captureRoot, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // A still-terminating grandchild can keep the capture files busy; leaking a temp dir is harmless.
  }
  return {
    status: outcome.status ?? null,
    signal: outcome.signal ?? null,
    error: outcome.error,
    timedOut,
    durationMs: Date.now() - startedAt,
    stdout,
    stderr,
    command: [invocation.command, ...invocation.args].join(' '),
  }
}

export function formatDuration(milliseconds) {
  return `${(milliseconds / 1000).toFixed(1)}s`
}

/** Keep the first lines/chars of a failure block so one noisy check cannot bury the verdict. */
export function boundText(text, maxLines, maxChars) {
  const lines = normalizeNewlines(text).split('\n')
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
  let rendered = lines.slice(0, maxLines).join('\n')
  if (rendered.length > maxChars) rendered = `${rendered.slice(0, maxChars)}\n[output truncated]`
  else if (lines.length > maxLines) rendered = `${rendered}\n[output truncated]`
  return rendered
}
