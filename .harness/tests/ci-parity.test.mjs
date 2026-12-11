import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import yaml from 'js-yaml'
import { registry } from '../checks/registry.mjs'

const root = resolve(import.meta.dirname, '../..')
const workflowPath = join(root, '.github', 'workflows', 'quality-gates.yml')
// Each CI group is proved by exactly one job; JOB_GROUPS is pinned to registry.ciGroups below.
const JOB_GROUPS = [['quality', 'quality'], ['compatibility', 'compat']]
const ALIAS = /^pnpm run check\b/u
const COMMAND_SEPARATOR = /\s*(?:&&|\|\||;|\r?\n)\s*/u

/** Split one `run:` block into the commands a shell would execute. */
function commandSegments(run) {
  return String(run).split(COMMAND_SEPARATOR).map(segment => segment.trim()).filter(Boolean)
}

function normalizedFlag(value) {
  if (typeof value !== 'string') return undefined
  const compact = value.trim().replace(/\s+/gu, '').toLowerCase()
  return compact.replace(/^(['"])(.*)\1$/u, '$2')
}

function isDisabled(condition) {
  if (condition === false) return true
  const flag = normalizedFlag(condition)
  return flag === 'false' || flag === '${{false}}'
}

function isTruthy(flag) {
  if (flag === true) return true
  const normalized = normalizedFlag(flag)
  return normalized === 'true' || normalized === '${{true}}'
}

const groupPattern = group => new RegExp(`--group(?:=|\\s+)${group}(?:\\s|$)`, 'u')

const jobSegments = job => (job.steps ?? [])
  .filter(step => typeof step.run === 'string')
  .flatMap(step => commandSegments(step.run))

/**
 * Reject a workflow that can pass while proving nothing: a skipped job or step, a
 * tolerated failure, or a check restated inside a chained or multi-line shell block.
 */
function workflowViolations(workflow, ciGroups = registry.ciGroups) {
  const violations = []
  const jobs = workflow?.jobs ?? {}
  for (const [jobId, job] of Object.entries(jobs)) {
    if (isDisabled(job.if)) violations.push(`job ${jobId} is disabled by if: ${JSON.stringify(job.if)}`)
    if (isTruthy(job['continue-on-error'])) violations.push(`job ${jobId} sets continue-on-error`)
    for (const [index, step] of (job.steps ?? []).entries()) {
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
  const allSegments = Object.values(jobs).flatMap(job => jobSegments(job))
  for (const [jobId, group] of JOB_GROUPS) {
    const job = jobs[jobId]
    if (job === undefined) {
      violations.push(`missing job ${jobId}`)
      continue
    }
    const aliases = jobSegments(job).filter(segment => ALIAS.test(segment))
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

async function loadWorkflow() {
  return yaml.load(await readFile(workflowPath, 'utf8'))
}

test('the committed workflow satisfies every CI parity rule', async () => {
  assert.deepEqual(JOB_GROUPS.map(([, group]) => group), registry.ciGroups)
  assert.deepEqual(workflowViolations(await loadWorkflow()), [])
})

test('reusable workflow inputs and compatibility artifacts survive the rewrite', async () => {
  const workflow = await loadWorkflow()
  const inputs = workflow.on?.workflow_call?.inputs ?? {}
  assert.ok(inputs['tarball-artifact'], 'tarball-artifact input must stay declared')
  assert.ok(inputs['dsh-source-artifact'], 'dsh-source-artifact input must stay declared')
  const steps = workflow.jobs.compatibility.steps
  assert.ok(steps.some(step => typeof step.uses === 'string' && step.uses.startsWith('actions/download-artifact@')))
  assert.ok(steps.some(step => typeof step.uses === 'string' && step.uses.startsWith('actions/upload-artifact@')))
})

test('package.json exposes exactly one check pointer into .harness', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.scripts.check, 'node .harness/check.mjs')
  assert.ok(!manifest.scripts.check.includes('&&'))
})

const qualitySteps = workflow => workflow.jobs.quality.steps

const mutations = [
  ['a job disabled with if: false', workflow => { workflow.jobs.quality.if = false }, /job quality is disabled/u],
  ['a job disabled with an if expression', workflow => {
    workflow.jobs.quality.if = '${{ false }}'
  }, /job quality is disabled/u],
  ['a job disabled with a quoted false', workflow => { workflow.jobs.quality.if = 'false' }, /job quality is disabled/u],
  ['a step disabled with if: false', workflow => {
    qualitySteps(workflow).push({ if: false, run: 'echo skipped' })
  }, /quality step \d+ is disabled/u],
  ['a step disabled with an if expression', workflow => {
    qualitySteps(workflow).push({ if: '${{ false }}', run: 'echo skipped' })
  }, /quality step \d+ is disabled/u],
  ['a job that tolerates failure', workflow => {
    workflow.jobs.quality['continue-on-error'] = true
  }, /job quality sets continue-on-error/u],
  ['a job that tolerates failure through a string', workflow => {
    workflow.jobs.quality['continue-on-error'] = 'true'
  }, /job quality sets continue-on-error/u],
  ['a job that tolerates failure through an expression', workflow => {
    workflow.jobs.quality['continue-on-error'] = '${{ true }}'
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
    aliasStep.run = 'pnpm run check --group compat'
  }, /alias does not select --group quality/u],
  ['a literal -- forwarded to pnpm', workflow => {
    const aliasStep = qualitySteps(workflow).find(step => typeof step.run === 'string' && ALIAS.test(step.run))
    aliasStep.run = 'pnpm run check -- --group quality'
  }, /forwards a literal -- to pnpm/u],
  ['a deleted CI job', workflow => { delete workflow.jobs.compatibility }, /missing job compatibility/u],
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
  workflow.jobs.quality.if = "inputs.dsh-source-artifact == '' && !cancelled()"
  qualitySteps(workflow).push({ if: "inputs.dsh-source-artifact == ''", run: 'pnpm exec true' })
  qualitySteps(workflow).push({ 'continue-on-error': "${{ inputs.tarball-artifact != '' }}", run: 'pnpm exec true' })
  assert.deepEqual(workflowViolations(workflow), [])
})
