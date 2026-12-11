import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_CAPTURE_BYTES = 256 * 1024
const CLOSE_GRACE_MS = 2_000
const CMD_ARGUMENT_UNSAFE = /[&|<>^%!"()\r\n\0]/u

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

export interface RunCommandOptions {
  readonly program: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly timeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
}

export interface CommandResult {
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly error: Error | undefined
  readonly timedOut: boolean
  readonly stdout: string
  readonly stderr: string
  readonly command: string
}

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/gu, '\n')
}

export function envValue(environment: NodeJS.ProcessEnv, key: string, platform = process.platform): string | undefined {
  if (environment[key] !== undefined) return environment[key]
  if (platform !== 'win32') return undefined
  const wanted = key.toLowerCase()
  return Object.entries(environment).find(([name, value]) => name.toLowerCase() === wanted && value !== undefined)?.[1]
}

/** Resolve an executable via PATH and PATHEXT without spawning a shell. */
export function findExecutable(
  name: string,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (isAbsolute(name)) {
    try { return statSync(name).isFile() ? name : undefined } catch { return undefined }
  }
  const delimiter = platform === 'win32' ? ';' : ':'
  const dirs = (envValue(environment, 'PATH', platform) ?? '')
    .split(delimiter).map(entry => entry.trim().replace(/^"(.*)"$/u, '$1')).filter(Boolean)
  if (dirs.length === 0) return undefined
  const pathext = envValue(environment, 'PATHEXT', platform)
  if (platform === process.platform && pathext === undefined) {
    return Bun.which(name, { PATH: dirs.join(delimiter) }) ?? undefined
  }
  const candidates = platform !== 'win32' || /\.[^.\\/]+$/u.test(name)
    ? [name]
    : (pathext ?? '.COM;.EXE;.BAT;.CMD').split(';').map(ext => ext.trim()).filter(Boolean)
        .map(ext => `${name}${ext.startsWith('.') ? ext : `.${ext}`}`)
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const fullPath = join(dir, candidate)
      try { if (statSync(fullPath).isFile()) return fullPath } catch { /* continue */ }
    }
  }
  return undefined
}

export function resolveArgv(
  program: string, args: readonly string[],
  environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === 'win32' && program === 'pnpm') {
    const execPath = envValue(environment, 'npm_execpath', platform)
    if (execPath !== undefined && /[\\/]pnpm(?:\.[cm]?js)?$/iu.test(execPath)) {
      return [envValue(environment, 'npm_node_execpath', platform) ?? process.execPath, execPath, ...args]
    }
    if (execPath !== undefined && /\.exe$/iu.test(execPath)) return [execPath, ...args]
  }
  const resolved = isAbsolute(program) ? program : findExecutable(program, environment, platform) ?? program
  if (platform === 'win32' && /\.(?:cmd|bat)$/iu.test(resolved)) {
    for (const arg of args) {
      if (CMD_ARGUMENT_UNSAFE.test(arg)) {
        throw new Error(`refusing to launch ${resolved}: unsafe cmd.exe metacharacter in ${JSON.stringify(arg)}`)
      }
    }
  }
  return [resolved, ...args]
}

export function isDirectRun(importMetaUrl: string, argv: readonly string[] = process.argv): boolean {
  const entry = argv[1]
  if (entry === undefined) return false
  const canon = (p: string): string => { try { return realpathSync.native(resolve(p)) } catch { return resolve(p) } }
  const self = canon(fileURLToPath(importMetaUrl))
  const target = canon(entry)
  return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target
}

async function readBounded(path: string): Promise<string> {
  try {
    const file = Bun.file(path)
    const size = file.size
    if (size === 0) return ''
    const text = normalizeNewlines(await file.slice(0, MAX_CAPTURE_BYTES).text())
    return size > MAX_CAPTURE_BYTES ? `${text}\n[output truncated at ${MAX_CAPTURE_BYTES} bytes]` : text
  } catch { return '' }
}

function killProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    Bun.spawnSync(['taskkill.exe', '/PID', String(pid), '/T', '/F'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true })
  } else {
    try { process.kill(-pid, 'SIGKILL') } catch { /* exited */ }
    try { process.kill(pid, 'SIGKILL') } catch { /* exited */ }
  }
}

/** Run one argv-array command with temp-file stdio and a hard tree-kill deadline. */
export async function runCommand({
  program, args = [], cwd, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env,
}: RunCommandOptions): Promise<CommandResult> {
  const argv = resolveArgv(program, args, env)
  const captureRoot = mkdtempSync(join(realpathSync.native(tmpdir()), 'dsh-legion-harness-'))
  const stdoutPath = join(captureRoot, 'stdout.log')
  const stderrPath = join(captureRoot, 'stderr.log')
  let child: Bun.Subprocess<'ignore', 'ignore', 'ignore'> | Bun.Subprocess
  try {
    child = Bun.spawn(argv, {
      cwd, env: env as Record<string, string | undefined>,
      stdin: 'ignore', stdout: Bun.file(stdoutPath), stderr: Bun.file(stderrPath), windowsHide: true,
    })
  } catch (error) {
    try { rmSync(captureRoot, { recursive: true, force: true, maxRetries: 3 }) } catch { /* ignore */ }
    return {
      status: null, signal: null, error: error instanceof Error ? error : new Error(String(error)),
      timedOut: false, stdout: '', stderr: '', command: argv.join(' '),
    }
  }

  let timedOut = false
  if (timeoutMs > 0) {
    const deadline = Promise.withResolvers<void>()
    const timer = setTimeout(() => { timedOut = true; killProcessTree(child.pid); deadline.resolve() }, timeoutMs)
    await Promise.race([child.exited, deadline.promise])
    clearTimeout(timer)
    if (timedOut) {
      const grace = Promise.withResolvers<void>()
      const graceTimer = setTimeout(grace.resolve, CLOSE_GRACE_MS)
      await Promise.race([child.exited, grace.promise])
      clearTimeout(graceTimer)
    }
  } else {
    await child.exited
  }

  const [stdout, stderr] = await Promise.all([readBounded(stdoutPath), readBounded(stderrPath)])
  try { rmSync(captureRoot, { recursive: true, force: true, maxRetries: 3 }) } catch { /* busy */ }
  return {
    status: timedOut ? null : child.exitCode,
    signal: timedOut ? 'SIGKILL' : (child.signalCode as NodeJS.Signals | null),
    error: undefined, timedOut, stdout, stderr, command: argv.join(' '),
  }
}

export function formatDuration(milliseconds: number): string {
  return `${(milliseconds / 1000).toFixed(1)}s`
}

export function boundText(text: string, maxLines: number, maxChars: number): string {
  const lines = normalizeNewlines(text).split('\n')
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop()
  let rendered = lines.slice(0, maxLines).join('\n')
  if (rendered.length > maxChars) rendered = `${rendered.slice(0, maxChars)}\n[output truncated]`
  else if (lines.length > maxLines) rendered = `${rendered}\n[output truncated]`
  return rendered
}
