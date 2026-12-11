#!/usr/bin/env node

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registry } from './checks/registry.mjs'
import { runHarness } from './lib/runner.mjs'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const { code } = await runHarness({ registry, root, argv: process.argv.slice(2) })
process.exitCode = code
