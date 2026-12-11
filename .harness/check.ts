#!/usr/bin/env bun

import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { registry } from './checks/registry.ts'
import { runHarness } from './lib/runner.ts'

// realpathSync.native expands 8.3 short names and junctions, so `cwd` stays canonical.
const root = realpathSync.native(fileURLToPath(new URL('..', import.meta.url)))
const { code } = await runHarness({ registry, root, argv: process.argv.slice(2) })
process.exitCode = code
