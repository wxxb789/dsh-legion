import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import yaml from 'js-yaml'
import { registry } from '../checks/registry.mjs'

const root = resolve(import.meta.dirname, '../..')
const workflowPath = join(root, '.github', 'workflows', 'quality-gates.yml')
const aliasPattern = /^pnpm run check\b/u

function runSteps(job) {
  return (job.steps ?? [])
    .filter(step => typeof step.run === 'string')
    .map(step => step.run.trim())
}

test('every CI-targeted group is wired to one harness alias call', async () => {
  const workflow = yaml.load(await readFile(workflowPath, 'utf8'))
  const jobs = workflow.jobs
  const targets = [['quality', 'quality'], ['compatibility', 'compat']]
  for (const [jobId, group] of targets) {
    assert.ok(jobs[jobId], `missing job ${jobId}`)
    const runs = runSteps(jobs[jobId])
    const aliases = runs.filter(run => aliasPattern.test(run))
    assert.equal(aliases.length, 1, `${jobId} must invoke the harness alias exactly once`)
    assert.match(aliases[0], new RegExp(`--group(?:=|\\s+)${group}\\b`, 'u'))
    assert.doesNotMatch(aliases[0], /--\s+--group/u, 'pnpm forwards a literal -- to the script')
    const restated = runs.filter(run => /^pnpm run\b/u.test(run) && !aliasPattern.test(run))
    assert.deepEqual(restated, [], `${jobId} restates individual checks instead of the alias`)
  }
  const allRuns = Object.values(jobs).flatMap(runSteps).join('\n')
  for (const group of registry.ciGroups) {
    assert.match(allRuns, new RegExp(`--group(?:=|\\s+)${group}\\b`, 'u'))
  }
})

test('reusable workflow inputs and compatibility artifacts survive the rewrite', async () => {
  const workflow = yaml.load(await readFile(workflowPath, 'utf8'))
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
