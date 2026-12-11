# dsh-legion harness

`bun run .harness/check.ts` is the single gate (`pnpm run check` alias; CI calls it with
`--group`). Strict TypeScript on Bun 1.4.5; `bun test` runs its self-tests.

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

The runner resolves the repo root from `import.meta.url` (`realpathSync.native`), working
from root, subdirs, or `$TEMP`. Pass `--group` directly (pnpm 11 forwards literal `--`).
Invalid or conflicting flags print usage to stderr and exit `2`.

## Groups

- `quality` (default): `harness-tests` (includes packaging exclusion & baseline tarball
  inventory), `harness-typecheck`, `eol` (in-process `git ls-files --eol`, fails closed on
  0 files or `i/crlf`/`i/mixed`), `lockfile-hygiene` (rejects corporate mirrors & `sha1-`),
  `secrets` (`gitleaks`, optional locally, fails if missing under `CI=true`), `typecheck`,
  `build`, `composition`, `contract`, `journal-contract`, `unit`, `reproducible-pack`, and
  `profile-install`.
- `compat`: `build`, `contract`, `journal-contract`, `recovery`, and `packed-delegation`
  (switches to `test:packed-delegation-supplied` when `DSH_LEGION_TARBALL_DIR` is set).
- `full`: all checks in registry order, including `benchmark-protocol`.

`profile-install` returns `SKIP` under `DSH_LEGION_SOURCE_INSTALL=1` or unpublished
companion version, `BOUNDARY` under `DSH_LEGION_OFFLINE=1`, and `FAIL` on registry errors.
Optional `SKIP`/`BOUNDARY` emits `GATE: PASS (partial: <ids>)`.

## Statuses and exit codes

`PASS`, `FAIL`, `SKIP`, `BOUNDARY`. Required checks rewrite non-`PASS` to `FAIL`; zero
executed checks fail. Exit `0` pass, `1` check failure, `2` usage error. Output is bounded
and timing is slowest-first.

## CI wiring & waivers

`.github/workflows/quality-gates.yml` runs `pnpm run check --group quality` and `--group
compat` (invoked by `ci.yml` and `release.yml`). `.harness/tests/ci-parity.test.ts` uses
`Bun.YAML.parse` to enforce group wiring, action SHA-pinning, pinned `bun-version`, and no
disabled/restated steps. No waivers are active (empty by default).

## Why published `scripts/*.mjs` stay in `scripts/`

`package.json:files` ships 22 `scripts/` files as product code. `.harness/` stays repo-only
and is verified excluded from both workspace tarballs by `.harness/tests/packaging.test.ts`
against `tests/fixtures/tarball-baseline.json`.

## Self-tests

`harness-tests` runs `bun test ./.harness/tests` (auto-discovering all `.test.ts` files).
`bunfig.toml` scopes `bun test` to `.harness/`. Self-tests cover runner plumbing, `process`
PATHEXT/timeout/tree-kill, `eol`, `lockfile-hygiene`, `secrets`, `profile-install` error
classification, `Bun.YAML.parse` CI parity, and packaging exclusion.
