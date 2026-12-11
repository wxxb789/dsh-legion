import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { findExecutable, runCommand } from '../lib/process.ts'
import type { CheckContext, CheckInvocation } from '../lib/runner.ts'

const TIMEOUT_MS = 2 * 60 * 1000

function stageFile(source: string, destination: string): void {
  mkdirSync(dirname(destination), { recursive: true })
  try {
    linkSync(source, destination)
  } catch {
    copyFileSync(source, destination)
  }
}

async function stageWorkingTree(root: string, env: NodeJS.ProcessEnv): Promise<
  | { readonly ok: true; readonly dir: string; readonly count: number }
  | { readonly ok: false; readonly detail: string; readonly output?: string }
> {
  const listed = await runCommand({
    program: 'git',
    args: ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    cwd: root,
    env,
    timeoutMs: 60_000,
  })
  if (listed.error !== undefined) {
    return { ok: false, detail: `git ls-files failed to start: ${listed.error.message}` }
  }
  if (listed.timedOut) {
    return { ok: false, detail: 'git ls-files timed out while enumerating files for secret scan' }
  }
  if (listed.status !== 0) {
    return {
      ok: false,
      detail: `git ls-files exited ${String(listed.status)}`,
      output: `${listed.stdout}\n${listed.stderr}`.trim(),
    }
  }

  const relativePaths = listed.stdout.split('\0').filter(Boolean)
  if (relativePaths.length === 0) {
    return { ok: false, detail: 'git ls-files returned 0 files to scan; refusing vacuous secret scan' }
  }

  const stageRoot = mkdtempSync(join(realpathSync.native(tmpdir()), 'dsh-legion-gitleaks-'))
  let stagedCount = 0
  try {
    for (const relativePath of relativePaths) {
      const source = join(root, relativePath)
      let stat
      try {
        stat = lstatSync(source)
      } catch {
        continue
      }
      if (!stat.isFile()) continue
      stageFile(source, join(stageRoot, relativePath))
      stagedCount += 1
    }
  } catch (error) {
    try { rmSync(stageRoot, { recursive: true, force: true, maxRetries: 3 }) } catch { /* ignore */ }
    return { ok: false, detail: `failed to stage files for secret scan: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (stagedCount === 0) {
    try { rmSync(stageRoot, { recursive: true, force: true, maxRetries: 3 }) } catch { /* ignore */ }
    return { ok: false, detail: '0 regular files staged for secret scan; refusing vacuous pass' }
  }
  return { ok: true, dir: stageRoot, count: stagedCount }
}

export async function checkSecrets({ root, env }: CheckContext): Promise<CheckInvocation> {
  const gitleaks = findExecutable('gitleaks', env)
  if (gitleaks === undefined) {
    if (env.CI === 'true') {
      return { status: 'FAIL', detail: 'gitleaks is required in CI (CI=true) but was not found on PATH' }
    }
    return { skip: 'gitleaks not found on PATH (optional locally; required in CI)' }
  }
  const configPath = join(root, '.gitleaks.toml')
  if (!existsSync(configPath)) {
    return { status: 'FAIL', detail: `missing required gitleaks config at ${configPath}` }
  }

  const staged = await stageWorkingTree(root, env)
  if (!staged.ok) {
    return staged.output !== undefined
      ? { status: 'FAIL', detail: staged.detail, output: staged.output }
      : { status: 'FAIL', detail: staged.detail }
  }

  try {
    const args = [
      'dir', '--no-banner', '--redact', '--exit-code', '1',
      '--max-target-megabytes', '5', '--log-level', 'error',
      '--config', configPath, '.',
    ]
    const result = await runCommand({ program: gitleaks, args, cwd: staged.dir, env, timeoutMs: TIMEOUT_MS })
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
    return { status: 'PASS', detail: `gitleaks working-tree scan clean (${staged.count} files)` }
  } finally {
    try { rmSync(staged.dir, { recursive: true, force: true, maxRetries: 3 }) } catch { /* ignore */ }
  }
}
