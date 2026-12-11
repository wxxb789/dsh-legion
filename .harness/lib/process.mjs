import { spawn, spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { resolveNativeInvocation } from '../../scripts/native-command.mjs'

const WINDOWS = process.platform === 'win32'
const MAX_CAPTURE_BYTES = 256 * 1024
const CLOSE_GRACE_MS = 2_000

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

export function normalizeNewlines(text) {
  return text.replace(/\r\n?/gu, '\n')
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
  const pathValue = environment.PATH ?? environment.Path ?? ''
  const extensions = platform === 'win32'
    ? [''].concat((environment.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean))
    : ['']
  const candidates = /\.[^.\\/]+$/u.test(name) ? [name] : extensions.map(extension => `${name}${extension}`)
  for (const directory of pathValue.split(platform === 'win32' ? ';' : ':').filter(Boolean)) {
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

function resolveInvocation(program, args, environment) {
  if (program === 'pnpm') {
    const invocation = resolveNativeInvocation('pnpm', args, { env: environment, findExecutable })
    if (invocation.command !== 'pnpm') return invocation
    const executable = findExecutable('pnpm', environment)
    if (executable === undefined) throw new Error('pnpm was not found on PATH')
    return { command: executable, args: invocation.args }
  }
  if (isAbsolute(program)) return { command: program, args: [...args] }
  return { command: findExecutable(program, environment) ?? program, args: [...args] }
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
  if (WINDOWS) {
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

const delay = milliseconds => new Promise(resolve => { setTimeout(resolve, milliseconds) })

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
      detached: !WINDOWS,
      stdio: ['ignore', stdoutDescriptor, stderrDescriptor],
    })
  } finally {
    closeSync(stdoutDescriptor)
    closeSync(stderrDescriptor)
  }

  const completion = new Promise(resolve => {
    child.once('error', error => { resolve({ error }) })
    child.once('close', (status, signal) => { resolve({ status, signal }) })
  })

  let timedOut = false
  let outcome
  if (timeoutMs > 0) {
    let timer
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
        resolve({ status: null, signal: 'SIGKILL' })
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
