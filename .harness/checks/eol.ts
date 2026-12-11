import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isDirectRun, normalizeNewlines, runCommand } from '../lib/process.ts'
import type { DirectOutcome } from '../lib/runner.ts'

const TIMEOUT_MS = 2 * 60 * 1000

export interface EolViolation {
  readonly index: string
  readonly path: string
}

export interface EolAnalysis {
  readonly total: number
  readonly violations: readonly EolViolation[]
}

/**
 * `git ls-files --eol` prints `i/<index-eol> w/<worktree-eol> attr/<attrs>\t<path>`.
 * Only `i/crlf` and `i/mixed` index entries violate the LF contract; zero tracked files
 * fails closed so an empty or misconfigured git query never passes vacuously.
 */
export function analyzeEolOutput(output: string): EolAnalysis {
  let total = 0
  const violations: EolViolation[] = []
  for (const line of normalizeNewlines(output).split('\n')) {
    if (line.trim() === '') continue
    total += 1
    const index = /^i\/(\S+)\s/u.exec(line)?.[1]
    if (index === undefined || (index !== 'crlf' && index !== 'mixed')) continue
    const tab = line.indexOf('\t')
    violations.push({ index, path: tab === -1 ? line.trim() : line.slice(tab + 1).trim() })
  }
  return { total, violations }
}

export async function checkEol(root: string): Promise<DirectOutcome> {
  const result = await runCommand({ program: 'git', args: ['ls-files', '--eol'], cwd: root, timeoutMs: TIMEOUT_MS })
  if (result.error !== undefined) {
    return { status: 'FAIL', detail: `git ls-files --eol could not start: ${result.error.message}` }
  }
  if (result.timedOut || result.status !== 0) {
    return { status: 'FAIL', detail: `git ls-files --eol exited ${String(result.status)}`, output: result.stderr.trim() }
  }
  const { total, violations } = analyzeEolOutput(result.stdout)
  if (total === 0) {
    return { status: 'FAIL', detail: 'git ls-files --eol returned 0 tracked files' }
  }
  if (violations.length === 0) {
    return { status: 'PASS', detail: `${total} tracked files, all LF` }
  }
  return {
    status: 'FAIL',
    detail: `${violations.length} of ${total} tracked files store CRLF/mixed in the index`,
    output: violations.map(v => `i/${v.index}  ${v.path}`).join('\n'),
  }
}

if (isDirectRun(import.meta.url)) {
  const repoRoot = realpathSync.native(fileURLToPath(new URL('../..', import.meta.url)))
  const outcome = await checkEol(repoRoot)
  if (outcome.status === 'PASS') {
    process.stdout.write(`eol check: ${outcome.detail}\n`)
    process.exitCode = 0
  } else {
    process.stderr.write(`eol check: ${outcome.detail}\n${outcome.output ? `${outcome.output}\n` : ''}`)
    process.exitCode = 1
  }
}
