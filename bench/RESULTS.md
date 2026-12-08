# Results

Engine `v1.0.0-beta.31`, local, one machine. Fixture `PKGS=3 FILES=1 TESTS=2`
(3 projects, 3 test files, 6 checks), same content for both variants; only the
module source in `dagger.toml` differs. Each measurement is one run after a
warm run, so the cache is populated.

Baseline is `origin/main` (at the time: `7952046`), candidate is this branch,
which leaves out of a project's source mount the packages it does not depend
on. Both run from their own git worktree against a byte-identical fixture
(`diff -r` clean apart from `dagger.toml`), so only the module source differs.

## The scenario that matters: edit one package's source

`printf 'export const touched = 3' >> packages/pkg-3/src/index.ts`, then
`dagger check --vitest -j 4`. Per-check wall time from `--progress=plain`,
each after a full warm run so the install layer is cached:

| | pkg-1 | pkg-2 | pkg-3 (edited) |
| --- | --- | --- | --- |
| `origin/main` | 5.6s | 5.6s | 1.8s |
| candidate | **0.1s** | **0.1s** | 1.9s |

`main` re-runs all three projects, because every project in a workspace mounts
the whole install root. The candidate re-runs only the project whose source
changed, and leaves the edited project's own cost untouched (1.8s → 1.9s is
noise). The saving scales with the number of projects: here 2 of 3 runs are
skipped, in a 40-package monorepo it would be 39 of 40.

An earlier run of this table on tag `v1.4.0` showed 16–17s rather than 5.6s
for the unaffected projects. That was a cold install layer inflating the
baseline; 5.6s is the honest number, and the shape of the result is the same.

## Correctness: the pruning must not hide a real failure

Breaking an assertion is a timing-free signal — a test that does not re-run
reports the stale pass. Both variants agree on every case:

| Edit | Expected | baseline | candidate |
| --- | --- | --- | --- |
| `pkg-3/src`: `a + b` → `a + b + 1` | pkg-3's 2 checks fail | 2 failed, 4 passed | 2 failed, 4 passed |
| `lib/src`: `n * scale` → `n * scale + 1` | all 6 fail (every project imports it) | 6 failed | 6 failed |
| none (clean tree) | all 6 pass | 6 passed | 6 passed |

Re-confirmed against `origin/main` on the fixed fixture: breaking
`@bench/lib` fails all 6 checks on the candidate.

The second row is the one that matters for the dependency closure: the shared
workspace package is still mounted for every project that depends on it, so
breaking it still fails all of them.

## An edit to a file nothing imports

`printf 'bench edit' >> packages/pkg-2/README.md` on v1.4.0 re-runs **nothing**
— the whole check tree resolves from cache in 1.9s, every span `DONE [0.0s]`.
So the engine's workspace tracking is already finer than "any edit invalidates
the mount": a file no exec reads does not enter the key. That makes the
`unrelated` row of the scenario matrix a non-problem, and it is why the first
measurement of this branch looked wrong — it was measured against the one case
that was already optimal.

Measured once, mechanism not established. Do not build on it without a second
look.

## The e2e suite

`dagger check --e2e -j 4` on this branch, rebased on `origin/main` and run
after `engine local-cache prune`: **43 passed, 0 failed** — the same as
pristine `origin/main`. Re-run green on the bench branch too, which stacks on
the perf change, so one run covers both.

Reading the log: `✘` lines inside a check are usually part of the assertion —
much of the suite deliberately makes Vitest fail. The suite-level signal is
the exit code, and the `dagger check "dag://…"` reproduction commands dagger
prints once per genuinely failing check. Zero of those means green.

Getting there was harder than it should have been, and the reason is worth
recording:

- Baseline from `origin/main`, not from the newest tag. `v1.4.0` was 3 commits
  behind and failed 14 checks under `beta.31`, almost all of them `selected-*`
  checks whose test-name identification PR #34 had already rewritten to use
  oxc-parser. Those failures said nothing about this branch.
- **Prune before attributing a failure.** The runs use
  `expect: ReturnType.ANY`, so an exec that exits 1 is a *successful* exec and
  is cached. One unlucky full-concurrency run produced six
  `[vitest-pool]: Failed to start forks worker` timeouts, and every later run
  replayed those six from cache — identical set every time, which reads
  exactly like a deterministic bug. Reverting the suspect line appeared to fix
  it, but only restored a digest that already had a cached pass.
- At full concurrency the suite forks 43 Vitest suites at once, which starves
  workers on a laptop. `-j 4` is the honest way to run it here.

## Mounting the source instead of copying it: not worth it

Bazel's `rules_js` links inputs into the sandbox rather than copying them, so
the question is whether `withDirectory` is costing us. Measured with two
throwaway functions that lay the same freshly-digested source over the same
install layer — one copying as `runner` does, one mounting it at a side path —
on `PKGS=40 FILES=25` (1000 test files) with a real install
(`node_modules` 38.6M, 42 `node_modules` directories, 227 symlinks):

| | run 1 | run 2 | run 3 | mean |
| --- | --- | --- | --- | --- |
| copy | 2194ms | 2117ms | 2179ms | 2191ms |
| mount | 2117ms | 1986ms | 2055ms | 2053ms |

140ms, ~6%, and that is the ceiling: the probe defeats the cache on every call
with a unique file, which no real run does.

It is also not reachable without restructuring the container. The install puts
`node_modules` inside `containerPath(root)` and the source is copied to that
same path; a mount there would shadow `node_modules`. Buying the 140ms means
mounting the source elsewhere and linking `node_modules` back in — the kind of
symlinked layout `rules_js` itself warns about for Vite-shaped tools. Closed.

## Not measured

- No regression guard in the suite: the optimization is a cache-key change, so
  nothing fails if it silently stops working. A guard would need a package in
  the pnpm fixture that nothing depends on, and an assertion that its files
  are absent from the run.
- The 8-package default fixture, and `PKGS=40` — the shape where the saving is
  largest.
- npm and yarn workspaces. Only pnpm was exercised.
- Cold-cache wall clock, which is dominated by the image pull and the install.
- Whether `2.2s` for the edited project is a full Vitest run or partly cached
  setup; the breakage tests prove it re-ran, not how much of it did.
