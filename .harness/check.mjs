#!/usr/bin/env node

import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { registry } from './checks/registry.mjs'
import { runHarness } from './lib/runner.mjs'

// realpathSync.native expands 8.3 short names and junctions, so `cwd` stays canonical.
const root = realpathSync.native(fileURLToPath(new URL('..', import.meta.url)))
const { code } = await runHarness({ registry, root, argv: process.argv.slice(2) })
process.exitCode = code
