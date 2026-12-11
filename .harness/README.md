# dsh-legion harness

`bun run .harness/check.ts` is the single gate for this repository. `pnpm run check` is the
root alias, and CI runs the same registry through it with `--group`. The harness is strict
TypeScript executed by Bun; `bun test` runs its self-tests.

## Commands

| Command | Runs |
|---|---|
| `bun run .harness/check.ts` | default group, `quality` |
| `bun run .harness/check.ts --group quality` | quality job steps |
| `bun run .harness/check.ts --group compat` | compatibility job steps |
| `bun run .harness/check.ts --group full` | every check, including `benchmark:protocol` |
| `bun run .harness/check.ts --list` | ids, groups, and titles |
| `bun run .harness/check.ts --json` | one JSON object, same exit codes |
| `bun test` | harness self-tests only |
| `pnpm run typecheck:harness` | type-check `.harness/` with `tsconfig.harness.json` |

The runner resolves the repository from its own file, so every form works from the repo
root, a subdirectory, or `$TEMP`.
pnpm 11 forwards a literal `--` to the script, so pass `--group` directly instead of
`-- --group`.
An unknown option, a repeated `--group`, or `--list` combined with `--group`/`--json`
prints usage to stderr and exits `2` instead of guessing.
Bun 1.4.5 is the reference runtime; CI installs it with `oven-sh/setup-bun` pinned to a
commit SHA, and `.harness/**/*.ts` is type-checked against `@types/bun`.

## Groups

- `quality` (default): harness self-tests, harness typecheck, tracked-file EOL, typecheck,
  build, built composition test, public and journal contracts, unit tests, reproducible
  pack, tarball inventory, and the registry installation of the packed package pair.
- `compat`: build, contracts, durable recovery, and packed delegation against the DSH
  channel named by `DSH_VERSION_CHANNEL`.
- `full`: all checks in registry order. `benchmark:protocol` is `full`-only because no
  workflow job runs it; it is recorded rather than silently omitted.

`profile-install` returns `SKIP` when `DSH_LEGION_SOURCE_INSTALL=1`, or when the exact
companion version is not yet published; `DSH_LEGION_OFFLINE=1` returns `BOUNDARY` instead,
because an unreachable registry is not proof that the package is missing. It is the only
optional check, so those runs print `GATE: PASS (partial: profile-install)`.
`packed-delegation` switches to `test:packed-delegation-supplied` when
`DSH_LEGION_TARBALL_DIR` names a prebuilt release tarball directory.

`eol` runs `git ls-files --eol` and fails when any tracked file is stored with `i/crlf`
or `i/mixed` in the index, which is what makes a Windows checkout rewrite the tree.

## Statuses and exit codes

`PASS`, `FAIL`, `SKIP`, and `BOUNDARY`. Every check is required unless its registry
entry is marked optional, so a required `SKIP`/`BOUNDARY` is rewritten to `FAIL`. Zero
executed checks fail. Exit `0` pass, `1` check failure, `2` bad invocation. Failures
print bounded output; timing is slowest-first.

## CI wiring

`.github/workflows/quality-gates.yml` calls `pnpm run check --group quality` in the
quality matrix and `pnpm run check --group compat` in the compatibility matrix. It does
not restate individual check steps. `.harness/tests/ci-parity.test.ts` parses that
workflow with `js-yaml` and fails if a group loses its alias call, a job or step is
disabled with a literal `false`, any job or step sets `continue-on-error`, or a check is
restated inside a `&&`, `||`, `;`, or multi-line `run:` block. Every rule has a mutation
test that proves it bites.

## Why published `scripts/*.mjs` stay in `scripts/`

`package.json` `files` ships 22 `scripts/` files (`benchmark-protocol.mjs`,
`verify-*.mjs`, `run-workspace-script.mjs`, and helpers) as product code. `.harness/` is
repo-only tooling and must not move into the tarball or change its inventory.
`.harness/tests/packaging.test.ts` runs `pnpm pack --dry-run` and asserts zero
`.harness/` entries plus an unchanged non-build inventory against
`tests/fixtures/tarball-baseline.json`.

## Self-tests

`.harness/tests/*.test.ts` run inside the `harness-tests` check via `bun test`.
`bunfig.toml` scopes a bare `bun test` to `.harness/` and preloads a longer default
timeout, so the vitest product suites are never collected. Coverage: runner plumbing
(CWD independence, `--list`, `--json`, exit `2`, required-set, zero-executed, timeout,
bounded output), argument conflicts, PATH/PATHEXT and `cmd.exe` launch resolution,
real-YAML CI parity, tracked-file EOL, and packaging exclusion. Negative fixtures prove
failures bite.
