import { isDirectRun, normalizeNewlines, runCommand } from '../lib/process.ts'

const TIMEOUT_MS = 2 * 60 * 1000

export interface EolViolation {
  readonly index: string
  readonly path: string
}

/**
 * `git ls-files --eol` prints `i/<index-eol> w/<worktree-eol> attr/<attrs>\t<path>`.
 * The index is the contract: a CRLF or mixed index entry is what a Windows checkout
 * turns back into a repository-wide diff, so only `i/crlf` and `i/mixed` fail.
 */
export function eolViolations(output: string): EolViolation[] {
  const violations: EolViolation[] = []
  for (const line of normalizeNewlines(output).split('\n')) {
    const index = /^i\/(\S+)\s/u.exec(line)?.[1]
    if (index === undefined || (index !== 'crlf' && index !== 'mixed')) continue
    const tab = line.indexOf('\t')
    violations.push({ index, path: tab === -1 ? line.trim() : line.slice(tab + 1).trim() })
  }
  return violations
}

async function run(cwd: string): Promise<number> {
  const result = await runCommand({ program: 'git', args: ['ls-files', '--eol'], cwd, timeoutMs: TIMEOUT_MS })
  if (result.error !== undefined) {
    process.stderr.write(`eol check: git ls-files --eol could not start: ${result.error.message}\n`)
    return 1
  }
  if (result.timedOut || result.status !== 0) {
    process.stderr.write(`eol check: git ls-files --eol exited ${String(result.status)}: ${result.stderr.trim()}\n`)
    return 1
  }
  const violations = eolViolations(result.stdout)
  if (violations.length === 0) {
    process.stdout.write('eol check: no tracked file stores CRLF or mixed line endings in the index\n')
    return 0
  }
  process.stderr.write('eol check: tracked text files must store LF in the index (i/lf)\n')
  for (const violation of violations) process.stderr.write(`  i/${violation.index}  ${violation.path}\n`)
  return 1
}

if (isDirectRun(import.meta.url)) process.exitCode = await run(process.cwd())
