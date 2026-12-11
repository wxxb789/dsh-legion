import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_TIMEOUT_MS, boundText, formatDuration, runCommand } from './process.ts'
import type { CommandResult } from './process.ts'

const FAILURE_LINE_LIMIT = 40
const FAILURE_CHAR_LIMIT = 8_000
const TOTAL_FAILURE_LINE_LIMIT = 200
const TOTAL_FAILURE_CHAR_LIMIT = 20_000

export type CheckStatus = 'PASS' | 'FAIL' | 'SKIP' | 'BOUNDARY'

export interface CheckContext {
  readonly root: string
  readonly env: NodeJS.ProcessEnv
}

export interface CommandInvocation {
  readonly program: string
  readonly args?: readonly string[]
  readonly timeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
}

export interface DirectOutcome {
  readonly status: CheckStatus
  readonly detail: string
  readonly output?: string
}

export type CheckInvocation =
  | CommandInvocation
  | { readonly skip: string }
  | { readonly boundary: string }
  | DirectOutcome

export interface HarnessCheck {
  readonly id: string
  readonly title: string
  readonly optional?: boolean
  readonly command: (context: CheckContext) => CheckInvocation | Promise<CheckInvocation>
}

export interface RegistryCheck extends HarnessCheck {
  readonly groups: readonly string[]
}

export interface HarnessRegistry {
  readonly title: string
  readonly checks: readonly HarnessCheck[]
  readonly groups: Readonly<Record<string, readonly string[]>>
  readonly defaultGroup: string
  readonly ciGroups: readonly string[]
}

export interface CheckResult {
  readonly id: string
  readonly title: string
  readonly required: boolean
  readonly status: CheckStatus
  readonly detail: string
  readonly output: string
  readonly ms: number
}

export interface PackageManifest {
  readonly version: string
  readonly scripts: Readonly<Record<string, string>>
  readonly files: readonly string[]
}

/** Validate the package.json fields the harness reads instead of trusting a bare cast. */
export function parsePackageManifest(source: string): PackageManifest {
  const value: unknown = JSON.parse(source)
  if (typeof value !== 'object' || value === null) throw new Error('package.json must contain a JSON object')
  if (!('version' in value) || typeof value.version !== 'string') {
    throw new Error('package.json version must be a string')
  }
  const rawScripts = 'scripts' in value ? value.scripts : undefined
  if (typeof rawScripts !== 'object' || rawScripts === null || Array.isArray(rawScripts)) {
    throw new Error('package.json scripts must be an object')
  }
  const scripts: Record<string, string> = {}
  for (const [name, entry] of Object.entries(rawScripts)) {
    if (typeof entry !== 'string') throw new Error(`package.json script ${name} must be a string`)
    scripts[name] = entry
  }
  const rawFiles = 'files' in value ? value.files : undefined
  if (!Array.isArray(rawFiles)) throw new Error('package.json files must be an array')
  const files: string[] = []
  for (const entry of rawFiles) {
    if (typeof entry !== 'string') throw new Error('package.json files entries must be strings')
    files.push(entry)
  }
  return { version: value.version, scripts, files }
}

export function readPackageManifest(root: string): PackageManifest {
  return parsePackageManifest(readFileSync(join(root, 'package.json'), 'utf8'))
}

export interface HarnessOptions {
  group: string
  json: boolean
  list: boolean
}

export interface WritableSink {
  write(chunk: string): unknown
}

export interface RunHarnessOptions {
  readonly registry: HarnessRegistry
  readonly root: string
  readonly argv?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly stdout?: WritableSink
  readonly stderr?: WritableSink
}

export interface HarnessOutcome {
  readonly code: number
  readonly ok: boolean
  readonly partial: readonly string[]
  readonly results: readonly CheckResult[]
}

export class UsageError extends Error {}

export function usageText(registry: HarnessRegistry): string {
  return `usage: bun run .harness/check.ts [--group <${Object.keys(registry.groups).join('|')}>] [--list] [--json]`
}

export function parseArguments(argv: readonly string[], registry: HarnessRegistry): HarnessOptions {
  const options: HarnessOptions = { group: registry.defaultGroup, json: false, list: false }
  let groupGiven = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === undefined) break
    if (argument === '--json') {
      options.json = true
    } else if (argument === '--list') {
      options.list = true
    } else if (argument === '--group' || argument.startsWith('--group=')) {
      if (groupGiven) throw new UsageError('--group may be given only once')
      const value = argument === '--group' ? argv[index + 1] : argument.slice('--group='.length)
      if (value === undefined) throw new UsageError('--group requires a value')
      options.group = value
      groupGiven = true
      if (argument === '--group') index += 1
    } else if (argument.startsWith('-')) {
      throw new UsageError(`unknown option: ${argument}`)
    } else {
      throw new UsageError(`unexpected argument: ${argument}`)
    }
  }
  if (options.list && groupGiven) throw new UsageError('--list cannot be combined with --group')
  if (options.list && options.json) throw new UsageError('--list cannot be combined with --json')
  if (!Object.hasOwn(registry.groups, options.group)) {
    throw new UsageError(`unknown group: ${options.group}`)
  }
  return options
}

export function listText(registry: HarnessRegistry): string {
  const lines = [`${registry.title} checks`, '']
  for (const [group, ids] of Object.entries(registry.groups)) {
    const marker = group === registry.defaultGroup ? ' (default)' : ''
    lines.push(`${group}${marker}`)
    for (const id of ids) {
      const check = registry.checks.find(candidate => candidate.id === id)
      if (check === undefined) throw new Error(`registry group ${group} references unknown check ${id}`)
      const optional = check.optional === true ? ' [optional]' : ''
      lines.push(`  ${id.padEnd(24)} ${check.title}${optional}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

function checkResult(
  check: HarnessCheck,
  status: CheckStatus,
  detail: string,
  output: string,
  startedAt: number,
): CheckResult {
  return {
    id: check.id,
    title: check.title,
    required: check.optional !== true,
    status,
    detail,
    output,
    ms: Date.now() - startedAt,
  }
}

function failureDetail(result: CommandResult): string {
  if (result.timedOut) return 'timed out'
  if (result.error !== undefined) return `spawn failed: ${result.error.message}`
  const firstLine = `${result.stderr}\n${result.stdout}`
    .split('\n')
    .map(line => line.trim())
    .find(line => line !== '')
  const summary = firstLine === undefined ? 'no output' : boundText(firstLine, 1, 240)
  return `exit ${String(result.status)}: ${summary}`
}

async function executeCheck(check: HarnessCheck, context: CheckContext): Promise<CheckResult> {
  const startedAt = Date.now()
  let invocation: CheckInvocation
  try {
    invocation = await check.command(context)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return checkResult(check, 'FAIL', `check configuration failed: ${message}`, '', startedAt)
  }
  if ('skip' in invocation) return checkResult(check, 'SKIP', invocation.skip, '', startedAt)
  if ('boundary' in invocation) return checkResult(check, 'BOUNDARY', invocation.boundary, '', startedAt)
  if ('status' in invocation) {
    return checkResult(check, invocation.status, invocation.detail, invocation.output ?? '', startedAt)
  }
  const result = await runCommand({
    program: invocation.program,
    args: invocation.args ?? [],
    cwd: context.root,
    timeoutMs: invocation.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    env: invocation.env ?? context.env,
  })
  const passed = !result.timedOut && result.error === undefined && result.status === 0
  return checkResult(
    check,
    passed ? 'PASS' : 'FAIL',
    passed ? 'exit 0' : failureDetail(result),
    passed ? '' : `${result.stdout}\n${result.stderr}`,
    startedAt,
  )
}

function boundedFailureBlocks(results: readonly CheckResult[]): string[] {
  const blocks = []
  let usedLines = 0
  let usedChars = 0
  for (const result of results) {
    if (result.status !== 'FAIL' || result.output.trim() === '') continue
    const excerpt = boundText(result.output, FAILURE_LINE_LIMIT, FAILURE_CHAR_LIMIT)
    if (excerpt === '') continue
    const blockLines = excerpt.split('\n')
    if (usedLines + blockLines.length > TOTAL_FAILURE_LINE_LIMIT
      || usedChars + excerpt.length > TOTAL_FAILURE_CHAR_LIMIT) {
      blocks.push(['  [remaining failure output omitted]'])
      break
    }
    usedLines += blockLines.length
    usedChars += excerpt.length
    blocks.push(blockLines.map(line => `  ${line}`))
  }
  return blocks.flat()
}

function renderHuman(
  registry: HarnessRegistry,
  options: HarnessOptions,
  results: readonly CheckResult[],
  partial: readonly string[],
  executed: number,
  ok: boolean,
): string {
  const lines = [`== ${registry.title} (group: ${options.group})`]
  for (const result of results) {
    lines.push(`${result.status.padEnd(5)} ${result.title} (${result.detail}) [${formatDuration(result.ms)}]`)
  }
  const failureOutput = boundedFailureBlocks(results)
  if (failureOutput.length > 0) lines.push(...failureOutput)
  lines.push('')
  if (executed === 0) lines.push('harness: zero checks executed')
  lines.push('Timing (slowest first):')
  for (const result of [...results].sort((left, right) => right.ms - left.ms)) {
    lines.push(`  ${formatDuration(result.ms).padStart(6)}  ${result.id}`)
  }
  const count = (status: CheckStatus): number => results.filter(result => result.status === status).length
  lines.push(
    `${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIP')} skipped, ${count('BOUNDARY')} boundary`,
  )
  if (!ok) lines.push('GATE: FAIL')
  else if (partial.length > 0) lines.push(`GATE: PASS (partial: ${partial.join(', ')})`)
  else lines.push('GATE: PASS')
  return `${lines.join('\n')}\n`
}

function renderJson(results: readonly CheckResult[], partial: readonly string[], ok: boolean): string {
  const payload = {
    schema_version: 1,
    ok,
    partial,
    checks: results.map(result => ({
      id: result.id,
      status: result.status,
      detail: result.detail,
      ms: Math.round(result.ms),
    })),
  }
  return `${JSON.stringify(payload)}\n`
}

export async function runHarness({
  registry, root, argv = [], env = process.env, stdout = process.stdout, stderr = process.stderr,
}: RunHarnessOptions): Promise<HarnessOutcome> {
  let options: HarnessOptions
  try {
    options = parseArguments(argv, registry)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    stderr.write(`${error.message}\n${usageText(registry)}\n`)
    return { code: 2, ok: false, partial: [], results: [] }
  }
  if (options.list) {
    stdout.write(listText(registry))
    return { code: 0, ok: true, partial: [], results: [] }
  }

  const ids = registry.groups[options.group]
  if (ids === undefined) throw new Error(`registry group ${options.group} is not defined`)
  const results: CheckResult[] = []
  for (const id of ids) {
    const check = registry.checks.find(candidate => candidate.id === id)
    if (check === undefined) throw new Error(`registry group ${options.group} references unknown check ${id}`)
    results.push(await executeCheck(check, { root, env }))
  }

  const normalized = results.map(result => result.required && result.status !== 'PASS' && result.status !== 'FAIL'
    ? { ...result, status: 'FAIL' as const, detail: `required check returned ${result.status}: ${result.detail}` }
    : result)
  const partial = normalized
    .filter(result => !result.required && (result.status === 'SKIP' || result.status === 'BOUNDARY'))
    .map(result => result.id)
  const executed = normalized.filter(result => result.status === 'PASS' || result.status === 'FAIL').length
  const ok = executed > 0 && !normalized.some(result => result.status === 'FAIL')
  const code = ok ? 0 : 1
  stdout.write(options.json
    ? renderJson(normalized, partial, ok)
    : renderHuman(registry, options, normalized, partial, executed, ok))
  return { code, ok, partial, results: normalized }
}
