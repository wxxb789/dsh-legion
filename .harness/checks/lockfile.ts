import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeNewlines } from '../lib/process.ts'
import type { DirectOutcome } from '../lib/runner.ts'

const FORBIDDEN_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ['corporate mirror (visualstudio.com)', /visualstudio\.com/iu],
  ['corporate mirror (pkgs.dev.azure.com)', /pkgs\.dev\.azure\.com/iu],
  ['corporate mirror (dev.azure.com)', /dev\.azure\.com/iu],
  ['corporate mirror (packagefeedproxy)', /packagefeedproxy/iu],
  ['weak SHA-1 integrity hash', /\bsha1-[A-Za-z0-9+/=]+/u],
]

const LOCKFILE_NAMES = ['pnpm-lock.yaml', 'bun.lock'] as const

export function lockfileViolations(name: string, content: string): string[] {
  const violations: string[] = []
  const lines = normalizeNewlines(content).split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    for (const [label, pattern] of FORBIDDEN_PATTERNS) {
      if (pattern.test(line)) {
        violations.push(`${name}:${index + 1}: ${label}: ${line.trim()}`)
      }
    }
    const tarballMatch = /^\s*tarball:\s*(\S+)/u.exec(line)
    if (tarballMatch?.[1] !== undefined && !/^https:\/\/registry\.npmjs\.org\//u.test(tarballMatch[1])) {
      violations.push(`${name}:${index + 1}: non-npmjs tarball URL: ${tarballMatch[1]}`)
    }
  }
  return violations
}

export function checkLockfiles(root: string): DirectOutcome {
  const present = LOCKFILE_NAMES.filter(name => existsSync(join(root, name)))
  if (present.length === 0) {
    return { status: 'FAIL', detail: 'no committed lockfile found (expected pnpm-lock.yaml or bun.lock)' }
  }
  const violations: string[] = []
  for (const name of present) {
    const content = readFileSync(join(root, name), 'utf8')
    if (content.trim() === '') {
      violations.push(`${name}:1: lockfile is empty`)
      continue
    }
    violations.push(...lockfileViolations(name, content))
  }
  if (violations.length === 0) {
    return { status: 'PASS', detail: `${present.join(', ')} clean` }
  }
  return {
    status: 'FAIL',
    detail: `${violations.length} lockfile hygiene violation(s)`,
    output: violations.join('\n'),
  }
}
