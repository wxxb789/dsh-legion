import { DEFAULT_TIMEOUT_MS, boundText, formatDuration, runCommand } from './process.mjs'

const STATUSES = new Set(['PASS', 'FAIL', 'SKIP', 'BOUNDARY'])
const FAILURE_LINE_LIMIT = 40
const FAILURE_CHAR_LIMIT = 8_000
const TOTAL_FAILURE_LINE_LIMIT = 200
const TOTAL_FAILURE_CHAR_LIMIT = 20_000

export class UsageError extends Error {}

export function usageText(registry) {
  return `usage: node .harness/check.mjs [--group <${Object.keys(registry.groups).join('|')}>] [--list] [--json]`
}

export function parseArguments(argv, registry) {
  const options = { group: registry.defaultGroup, json: false, list: false }
  let groupGiven = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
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

export function listText(registry) {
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

function failureDetail(result) {
  if (result.timedOut) return 'timed out'
  if (result.error !== undefined) return `spawn failed: ${result.error.message}`
  const firstLine = `${result.stderr}\n${result.stdout}`
    .split('\n')
    .map(line => line.trim())
    .find(line => line !== '')
  const summary = firstLine === undefined ? 'no output' : boundText(firstLine, 1, 240)
  return `exit ${String(result.status)}: ${summary}`
}

async function executeCheck(check, context) {
  const startedAt = Date.now()
  let invocation
  try {
    invocation = await check.command(context)
  } catch (error) {
    return {
      id: check.id,
      title: check.title,
      required: check.optional !== true,
      status: 'FAIL',
      detail: `check configuration failed: ${error.message}`,
      output: '',
      ms: Date.now() - startedAt,
    }
  }
  if (invocation?.skip !== undefined) {
    return {
      id: check.id,
      title: check.title,
      required: check.optional !== true,
      status: 'SKIP',
      detail: String(invocation.skip),
      output: '',
      ms: Date.now() - startedAt,
    }
  }
  if (invocation?.boundary !== undefined) {
    return {
      id: check.id,
      title: check.title,
      required: check.optional !== true,
      status: 'BOUNDARY',
      detail: String(invocation.boundary),
      output: '',
      ms: Date.now() - startedAt,
    }
  }
  if (typeof invocation?.program !== 'string') {
    return {
      id: check.id,
      title: check.title,
      required: check.optional !== true,
      status: 'FAIL',
      detail: 'check returned no command',
      output: '',
      ms: Date.now() - startedAt,
    }
  }
  const result = await runCommand({
    program: invocation.program,
    args: invocation.args ?? [],
    cwd: context.root,
    timeoutMs: invocation.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    env: invocation.env ?? context.env,
  })
  const passed = !result.timedOut && result.error === undefined && result.status === 0
  return {
    id: check.id,
    title: check.title,
    required: check.optional !== true,
    status: passed ? 'PASS' : 'FAIL',
    detail: passed ? 'exit 0' : failureDetail(result),
    output: passed ? '' : `${result.stdout}\n${result.stderr}`,
    ms: Date.now() - startedAt,
  }
}

function boundedFailureBlocks(results) {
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

function renderHuman(registry, options, results, partial, executed, ok) {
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
  const count = status => results.filter(result => result.status === status).length
  lines.push(
    `${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIP')} skipped, ${count('BOUNDARY')} boundary`,
  )
  if (!ok) lines.push('GATE: FAIL')
  else if (partial.length > 0) lines.push(`GATE: PASS (partial: ${partial.join(', ')})`)
  else lines.push('GATE: PASS')
  return `${lines.join('\n')}\n`
}

function renderJson(results, partial, ok) {
  const payload = {
    schema_version: 1,
    ok,
    partial,
    checks: results.map(result => ({
      id: result.id,
      status: STATUSES.has(result.status) ? result.status : 'FAIL',
      detail: result.detail,
      ms: Math.round(result.ms),
    })),
  }
  return `${JSON.stringify(payload)}\n`
}

export async function runHarness({
  registry, root, argv = [], env = process.env, stdout = process.stdout, stderr = process.stderr,
}) {
  let options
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

  const results = []
  for (const id of registry.groups[options.group]) {
    const check = registry.checks.find(candidate => candidate.id === id)
    if (check === undefined) throw new Error(`registry group ${options.group} references unknown check ${id}`)
    results.push(await executeCheck(check, { root, env }))
  }

  for (const result of results) {
    if (result.required && result.status !== 'PASS' && result.status !== 'FAIL') {
      result.detail = `required check returned ${result.status}: ${result.detail}`
      result.status = 'FAIL'
    }
  }
  const partial = results
    .filter(result => !result.required && (result.status === 'SKIP' || result.status === 'BOUNDARY'))
    .map(result => result.id)
  const executed = results.filter(result => result.status === 'PASS' || result.status === 'FAIL').length
  const ok = executed > 0 && !results.some(result => result.status === 'FAIL')
  const code = ok ? 0 : 1
  stdout.write(options.json
    ? renderJson(results, partial, ok)
    : renderHuman(registry, options, results, partial, executed, ok))
  return { code, ok, partial, results }
}
