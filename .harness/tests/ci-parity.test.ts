import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'
import { registry } from '../checks/registry.ts'
import { parsePackageManifest } from '../lib/runner.ts'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const workflowsDir = join(root, '.github', 'workflows')
const workflowPath = join(workflowsDir, 'quality-gates.yml')
// Each CI group is proved by exactly one job; JOB_GROUPS is pinned to registry.ciGroups below.
const JOB_GROUPS: readonly (readonly [string, string])[] = [['quality', 'quality'], ['compatibility', 'compat']]
const ALIAS = /^pnpm run check\b/u
const COMMAND_SEPARATOR = /\s*(?:&&|\|\||;|\r?\n)\s*/u

interface WorkflowStep {
  if?: unknown
  'continue-on-error'?: unknown
  run?: unknown
  uses?: unknown
  with?: Record<string, unknown>
}

interface WorkflowJob {
  if?: unknown
  'continue-on-error'?: unknown
  uses?: unknown
  steps?: WorkflowStep[]
}

interface WorkflowDocument {
  on?: { workflow_call?: { inputs?: Record<string, unknown> } }
  jobs: Record<string, WorkflowJob>
}

/** Split one `run:` block into the commands a shell would execute. */
function commandSegments(run: string): string[] {
  return run.split(COMMAND_SEPARATOR).map(segment => segment.trim()).filter(Boolean)
}

function normalizedFlag(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const compact = value.trim().replace(/\s+/gu, '').toLowerCase()
  return compact.replace(/^(['"])(.*)\1$/u, '$2')
}

function isDisabled(condition: unknown): boolean {
  if (condition === false) return true
  const flag = normalizedFlag(condition)
  return flag === 'false' || flag === '${{false}}'
}

function isTruthy(flag: unknown): boolean {
  if (flag === true) return true
  const normalized = normalizedFlag(flag)
  return normalized === 'true' || normalized === '${{true}}'
}

const groupPattern = (group: string): RegExp => new RegExp(`--group(?:=|\\s+)${group}(?:\\s|$)`, 'u')

const jobSegments = (job: WorkflowJob): string[] => (job.steps ?? [])
  .flatMap(step => typeof step.run === 'string' ? commandSegments(step.run) : [])

function job(workflow: WorkflowDocument, id: string): WorkflowJob {
  const value = workflow.jobs[id]
  assert.ok(value !== undefined, `workflow job ${id} must exist`)
  return value
}

function qualitySteps(workflow: WorkflowDocument): WorkflowStep[] {
  return job(workflow, 'quality').steps ?? []
}

/**
 * Reject a workflow that can pass while proving nothing: a skipped job or step, a
 * tolerated failure, or a check restated inside a chained or multi-line shell block.
 */
function workflowViolations(workflow: WorkflowDocument, ciGroups: readonly string[] = registry.ciGroups): string[] {
  const violations = []
  const jobs = workflow.jobs
  for (const [jobId, entry] of Object.entries(jobs)) {
    if (isDisabled(entry.if)) violations.push(`job ${jobId} is disabled by if: ${JSON.stringify(entry.if)}`)
    if (isTruthy(entry['continue-on-error'])) violations.push(`job ${jobId} sets continue-on-error`)
    for (const [index, step] of (entry.steps ?? []).entries()) {
      const label = `${jobId} step ${index + 1}`
      if (isDisabled(step.if)) violations.push(`${label} is disabled by if: ${JSON.stringify(step.if)}`)
      if (isTruthy(step['continue-on-error'])) violations.push(`${label} sets continue-on-error`)
      if (typeof step.run !== 'string') continue
      for (const segment of commandSegments(step.run)) {
        const invokesAlias = ALIAS.test(segment)
        if (invokesAlias && /--\s+--group/u.test(segment)) {
          violations.push(`${label} forwards a literal -- to pnpm: ${JSON.stringify(segment)}`)
        }
        if (/^pnpm run\b/u.test(segment) && !invokesAlias) {
          violations.push(`${label} restates ${JSON.stringify(segment)} instead of the harness alias`)
        }
      }
    }
  }
  const allSegments = Object.values(jobs).flatMap(jobEntry => jobSegments(jobEntry))
  for (const [jobId, group] of JOB_GROUPS) {
    const entry = jobs[jobId]
    if (entry === undefined) {
      violations.push(`missing job ${jobId}`)
      continue
    }
    const aliases = jobSegments(entry).filter(segment => ALIAS.test(segment))
    if (aliases.length !== 1) {
      violations.push(`job ${jobId} must invoke the harness alias exactly once, found ${aliases.length}`)
    }
    for (const alias of aliases.filter(segment => !groupPattern(group).test(segment))) {
      violations.push(`job ${jobId} alias does not select --group ${group}: ${JSON.stringify(alias)}`)
    }
  }
  for (const group of ciGroups) {
    if (!allSegments.some(segment => groupPattern(group).test(segment))) {
      violations.push(`no workflow step selects --group ${group}`)
    }
  }
  return violations
}

async function loadWorkflow(path = workflowPath): Promise<WorkflowDocument> {
  const value: unknown = Bun.YAML.parse(await readFile(path, 'utf8'))
  assert.ok(typeof value === 'object' && value !== null, 'workflow must be a mapping')
  const workflow = value as WorkflowDocument
  assert.ok(typeof workflow.jobs === 'object' && workflow.jobs !== null, 'workflow.jobs must be a mapping')
  return workflow
}

function actionPinViolations(file: string, workflow: WorkflowDocument): string[] {
  const violations: string[] = []
  for (const [jobId, entry] of Object.entries(workflow.jobs)) {
    if (typeof entry.uses === 'string' && !entry.uses.startsWith('./') && !/@[0-9a-f]{40}$/u.test(entry.uses)) {
      violations.push(`${file} job ${jobId} uses unpinned action ${entry.uses}`)
    }
    for (const [index, step] of (entry.steps ?? []).entries()) {
      if (typeof step.uses !== 'string' || step.uses.startsWith('./')) continue
      if (!/@[0-9a-f]{40}$/u.test(step.uses)) {
        violations.push(`${file} ${jobId} step ${index + 1} uses unpinned action ${step.uses}`)
      }
      if (step.uses.startsWith('oven-sh/setup-bun@')) {
        const version = step.with?.['bun-version']
        if (typeof version !== 'string' || version.trim() === '' || version === 'latest') {
          violations.push(`${file} ${jobId} step ${index + 1} must pin an explicit bun-version`)
        }
      }
    }
  }
  return violations
}

test('the committed workflow satisfies every CI parity rule', async () => {
  assert.deepEqual(JOB_GROUPS.map(([, group]) => group), registry.ciGroups)
  assert.deepEqual(workflowViolations(await loadWorkflow()), [])
})

test('all GitHub workflows SHA-pin third-party actions and pin explicit bun-version', async () => {
  const files = (await readdir(workflowsDir)).filter(name => /\.ya?ml$/u.test(name)).sort()
  assert.ok(files.includes('ci.yml') && files.includes('release.yml') && files.includes('quality-gates.yml'))
  const violations: string[] = []
  for (const file of files) {
    const wf = await loadWorkflow(join(workflowsDir, file))
    violations.push(...actionPinViolations(file, wf))
    if (file === 'ci.yml' || file === 'release.yml') {
      assert.ok(
        Object.values(wf.jobs).some(j => j.uses === './.github/workflows/quality-gates.yml'),
        `${file} must delegate gates to quality-gates.yml`,
      )
    }
  }
  assert.deepEqual(violations, [])
})

test('reusable workflow inputs and compatibility artifacts survive the rewrite', async () => {
  const workflow = await loadWorkflow()
  const inputs = workflow.on?.workflow_call?.inputs ?? {}
  assert.ok(inputs['tarball-artifact'], 'tarball-artifact input must stay declared')
  assert.ok(inputs['dsh-source-artifact'], 'dsh-source-artifact input must stay declared')
  const steps = job(workflow, 'compatibility').steps ?? []
  assert.ok(steps.some(step => typeof step.uses === 'string' && step.uses.startsWith('actions/download-artifact@')))
  assert.ok(steps.some(step => typeof step.uses === 'string' && step.uses.startsWith('actions/upload-artifact@')))
})

test('package.json exposes exactly one check pointer into .harness', async () => {
  const manifest = parsePackageManifest(await readFile(join(root, 'package.json'), 'utf8'))
  const checkScript = manifest.scripts.check
  assert.ok(checkScript !== undefined, 'package.json must expose a check script')
  assert.equal(checkScript, 'bun run .harness/check.ts')
  assert.ok(!checkScript.includes('&&'))
})

const mutations: readonly (readonly [string, (workflow: WorkflowDocument) => void, RegExp])[] = [
  ['a job disabled with if: false', workflow => { job(workflow, 'quality').if = false }, /job quality is disabled/u],
  ['a job disabled with an if expression', workflow => {
    job(workflow, 'quality').if = '${{ false }}'
  }, /job quality is disabled/u],
  ['a job disabled with a quoted false', workflow => { job(workflow, 'quality').if = 'false' }, /job quality is disabled/u],
  ['a step disabled with if: false', workflow => {
    qualitySteps(workflow).push({ if: false, run: 'echo skipped' })
  }, /quality step \d+ is disabled/u],
  ['a step disabled with an if expression', workflow => {
    qualitySteps(workflow).push({ if: '${{ false }}', run: 'echo skipped' })
  }, /quality step \d+ is disabled/u],
  ['a job that tolerates failure', workflow => {
    job(workflow, 'quality')['continue-on-error'] = true
  }, /job quality sets continue-on-error/u],
  ['a job that tolerates failure through a string', workflow => {
    job(workflow, 'quality')['continue-on-error'] = 'true'
  }, /job quality sets continue-on-error/u],
  ['a job that tolerates failure through an expression', workflow => {
    job(workflow, 'quality')['continue-on-error'] = '${{ true }}'
  }, /job quality sets continue-on-error/u],
  ['a step that tolerates failure', workflow => {
    qualitySteps(workflow).push({ 'continue-on-error': true, run: 'pnpm exec true' })
  }, /quality step \d+ sets continue-on-error/u],
  ['a step that tolerates failure through an expression', workflow => {
    qualitySteps(workflow).push({ 'continue-on-error': '${{ true }}', run: 'pnpm exec true' })
  }, /quality step \d+ sets continue-on-error/u],
  ['a restated check chained with &&', workflow => {
    qualitySteps(workflow).push({ run: 'pnpm run typecheck && pnpm run test:unit' })
  }, /restates "pnpm run typecheck"/u],
  ['a restated check chained with ;', workflow => {
    qualitySteps(workflow).push({ run: 'pnpm run typecheck; pnpm run test:unit' })
  }, /restates "pnpm run typecheck"/u],
  ['a restated check chained with ||', workflow => {
    qualitySteps(workflow).push({ run: 'pnpm run typecheck || pnpm run test:unit' })
  }, /restates "pnpm run typecheck"/u],
  ['a restated check on its own line', workflow => {
    qualitySteps(workflow).push({ run: 'pnpm run typecheck\npnpm run test:unit' })
  }, /restates "pnpm run typecheck"/u],
  ['an alias invoked twice', workflow => {
    qualitySteps(workflow).push({ run: 'pnpm run check --group quality' })
  }, /must invoke the harness alias exactly once, found 2/u],
  ['an alias that selects the wrong group', workflow => {
    const aliasStep = qualitySteps(workflow).find(step => typeof step.run === 'string' && ALIAS.test(step.run))
    assert.ok(aliasStep !== undefined, 'quality job must invoke the harness alias')
    aliasStep.run = 'pnpm run check --group compat'
  }, /alias does not select --group quality/u],
  ['a literal -- forwarded to pnpm', workflow => {
    const aliasStep = qualitySteps(workflow).find(step => typeof step.run === 'string' && ALIAS.test(step.run))
    assert.ok(aliasStep !== undefined, 'quality job must invoke the harness alias')
    aliasStep.run = 'pnpm run check -- --group quality'
  }, /forwards a literal -- to pnpm/u],
  ['a deleted CI job', workflow => { Reflect.deleteProperty(workflow.jobs, 'compatibility') }, /missing job compatibility/u],
]

for (const [name, mutate, pattern] of mutations) {
  test(`CI parity rejects ${name}`, async () => {
    const workflow = await loadWorkflow()
    mutate(workflow)
    const violations = workflowViolations(workflow)
    assert.notDeepEqual(violations, [], `${name} was not detected`)
    assert.match(violations.join('\n'), pattern)
  })
}

test('CI parity ignores expressions that are not literal false or true', async () => {
  const workflow = await loadWorkflow()
  job(workflow, 'quality').if = "inputs.dsh-source-artifact == '' && !cancelled()"
  qualitySteps(workflow).push({ if: "inputs.dsh-source-artifact == ''", run: 'pnpm exec true' })
  qualitySteps(workflow).push({ 'continue-on-error': "${{ inputs.tarball-artifact != '' }}", run: 'pnpm exec true' })
  assert.deepEqual(workflowViolations(workflow), [])
})
