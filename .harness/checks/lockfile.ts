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
const NPMJS_PREFIX = /^https:\/\/registry\.npmjs\.org\//u
const TARBALL_KEY_VALUE = /\btarball:\s*(?:'([^']+)'|"([^"]+)"|([^,\s}]+))/gu
const BUN_LOCK_URL = /"(https?:\/\/[^"]+)"/gu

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
    for (const match of line.matchAll(TARBALL_KEY_VALUE)) {
      const url = (match[1] ?? match[2] ?? match[3] ?? '').trim()
      if (url !== '' && !NPMJS_PREFIX.test(url)) {
        violations.push(`${name}:${index + 1}: non-npmjs tarball URL: ${url}`)
      }
    }
    if (name === 'bun.lock') {
      for (const match of line.matchAll(BUN_LOCK_URL)) {
        const url = match[1] ?? ''
        if (/\.(?:tgz|tar\.gz)(?:[?#].*)?$/iu.test(url) && !NPMJS_PREFIX.test(url)) {
          violations.push(`${name}:${index + 1}: non-npmjs tarball URL: ${url}`)
        }
      }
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
