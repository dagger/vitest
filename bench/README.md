# Module benchmark

What a `dagger check` of this module costs, and — the number that actually
matters — **how much of it one edit invalidates**.

## Why these numbers

Wall clock on a cold cache measures the engine, the base image pull and
`pnpm install`, not the module. The module's own quality shows up in the
incremental case: after a full run, how many `vitest` executions does a
one-file edit force? That is an integer with no variance, so it separates
designs far better than seconds do.

`cached` in the results table is therefore the primary metric; `wall` is
context.

## Fixture

`gen.sh` writes a synthetic pnpm workspace to `bench/.work/mono`:
`PKGS` packages (default 8), each its own Vitest project with `FILES` test
files of `TESTS` tests, all depending on one shared `@bench/lib`. It is a git
repo, so scenario resets are `git checkout` and the `--changed` experiments
have a real history.

Defaults give 8 projects / 32 test files / 160 checks. `PKGS=40 FILES=10`
gives a monorepo-shaped load (400 files, 2000 checks) — use it to see whether
a cost is per-project, per-file or per-test.

The real-world counterparts worth re-running the matrix against:

- `.dagger/modules/e2e/testdata/pnpm-workspace` — a real 2-package workspace.
- `TomChv/dagger-playground/typescript/test-collections/vitest` — 5 projects,
  18 files, separate install roots per package (so no shared workspace root).

## Scenarios

Run after a full `dagger check`, except `cold`/`one-test` which prune first.

| Scenario | Edit | Ideal | `main` | this branch |
| --- | --- | --- | --- | --- |
| `cold` | pruned engine cache | n/a — baseline cost | all | all |
| `warm` | none | 0 runs | 0 runs | 0 runs |
| `test-file` | one test file in pkg-1 | 1 project | all projects | not measured |
| `src` | `pkg-1/src/index.ts` | 1 project | **all projects** | **1 project** |
| `shared-lib` | `lib/src/index.ts` | all (truly affected) | all | all |
| `unrelated` | `pkg-2/README.md` (imported by nothing) | 0 runs | 0 runs | not measured |
| `manifest` | root `package.json` | install + all | install + all | not measured |
| `new-file` | add a test file to pkg-1 | 1 project, +5 checks | all projects | not measured |
| `one-test` | select a single test, cold | 1 project | 1 project | 1 project |

`src` is the gap the work targets, and the measured numbers are in
[RESULTS.md](./RESULTS.md): every project of a workspace mounts the whole
install root, so an edit to any package's source invalidates every project's
run. `unrelated` turned out not to be a gap at all — the engine already keeps
a file that no exec reads out of the key.

## Running it

```bash
# ask which engine first; RELEASE=installed uses the one on PATH
RELEASE=v1.0.0-beta.26 ./bench/gen.sh
RELEASE=v1.0.0-beta.26 VARIANT=v1.4.0 ./bench/bench.sh

# then the candidate, same fixture and engine
MODULE=../../.. ./bench/gen.sh
RELEASE=v1.0.0-beta.26 VARIANT=candidate ./bench/bench.sh
```

`gen.sh` writes the module source into the fixture's `dagger.toml`:
`MODULE=github.com/dagger/vitest@v1.5.0` for a released baseline, or
`MODULE=../../..` for a checkout. To compare two commits, give each its own
`git worktree`, copy `bench/` into both and run `gen.sh` in each with the
default `MODULE` — the fixture is deterministic, so `diff -r` between the two
`.work/mono` trees should be clean apart from `dagger.toml`. Baseline from
`origin/main`, not from the newest tag; a tag can be behind and fail for
reasons already fixed. `ENGINE=cloud` traces the runs in Dagger
Cloud (worse timing fidelity, better forensics); `ENGINE=local` with
`prune` is the one to quote.

Results append to `bench/RESULTS.md`; per-run `--progress=plain` logs land in
`bench/.work/logs/` so every count can be audited.

## Caveats

- `VitestProject.test`, `runFiles` and `list` carry a `DAGGER_VITEST_CACHE_BUSTER`
  (`UUID.v7`), so they never cache. Only the check path (`sharedRun`) is
  measurable; `bench.sh` uses `dagger check` for that reason.
- The executed/cached split is scraped from `--progress=plain`. Eyeball one
  log per engine version before trusting the integers.
- One engine, one machine, one run each by default. Set `REPEAT=3` for wall
  clock; the span counts do not need repeats.
