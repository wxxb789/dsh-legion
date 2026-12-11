import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { findExecutable, runCommand } from '../lib/process.ts'
import type { CheckContext, CheckInvocation } from '../lib/runner.ts'

const TIMEOUT_MS = 2 * 60 * 1000

export async function checkSecrets({ root, env }: CheckContext): Promise<CheckInvocation> {
  const gitleaks = findExecutable('gitleaks', env)
  if (gitleaks === undefined) {
    if (env.CI === 'true') {
      return { status: 'FAIL', detail: 'gitleaks is required in CI (CI=true) but was not found on PATH' }
    }
    return { skip: 'gitleaks not found on PATH (optional locally; required in CI)' }
  }
  const args = ['git', '--no-banner', '--redact', '--exit-code', '1', '--max-target-megabytes', '5', '--log-level', 'error']
  const configPath = join(root, '.gitleaks.toml')
  if (existsSync(configPath)) args.push('--config', configPath)
  const result = await runCommand({ program: gitleaks, args, cwd: root, env, timeoutMs: TIMEOUT_MS })
  if (result.error !== undefined) {
    return { status: 'FAIL', detail: `gitleaks failed to start: ${result.error.message}` }
  }
  if (result.timedOut) {
    return { status: 'FAIL', detail: 'gitleaks timed out' }
  }
  if (result.status !== 0) {
    return {
      status: 'FAIL',
      detail: `gitleaks exited ${String(result.status)}`,
      output: `${result.stdout}\n${result.stderr}`.trim(),
    }
  }
  return { status: 'PASS', detail: 'gitleaks git scan clean' }
}
