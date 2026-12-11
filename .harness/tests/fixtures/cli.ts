import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runHarness } from '../../lib/runner.ts'
import type { HarnessCheck, HarnessRegistry } from '../../lib/types.ts'

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

const passing: HarnessCheck = {
  id: 'fixture-pass',
  title: 'fixture pass',
  command: () => ({ program: process.execPath, args: ['-e', 'process.exit(0)'] }),
}

const scenarios: Readonly<Record<string, readonly HarnessCheck[]>> = {
  pass: [passing],
  fail: [{
    id: 'fixture-fail',
    title: 'fixture fail',
    command: () => ({
      program: process.execPath,
      args: ['-e', "process.stderr.write('fixture failure\\n'); process.exit(3)"],
    }),
  }],
  partial: [
    passing,
    {
      id: 'fixture-optional',
      title: 'fixture optional',
      optional: true,
      command: () => ({ skip: 'fixture boundary' }),
    },
  ],
}

const scenario = process.env.HARNESS_FIXTURE ?? 'pass'
const checks = scenarios[scenario]
if (checks === undefined) throw new Error(`unknown fixture scenario: ${scenario}`)

const registry: HarnessRegistry = {
  title: 'fixture harness',
  checks,
  groups: { fixture: checks.map(check => check.id) },
  defaultGroup: 'fixture',
  ciGroups: [],
}

const { code } = await runHarness({ registry, root, argv: process.argv.slice(2) })
process.exitCode = code
