#!/usr/bin/env bash
# Measure what a `dagger check` of the module costs, and how much of it a
# one-file edit invalidates. See bench/README.md.
#
#   RELEASE=v1.0.0-beta.26 ./bench/gen.sh && RELEASE=v1.0.0-beta.26 ./bench/bench.sh
set -euo pipefail

RELEASE=${RELEASE:-installed}
ENGINE=${ENGINE:-local}
VARIANT=${VARIANT:-candidate}
REPEAT=${REPEAT:-1}
SCENARIOS=${SCENARIOS:-cold warm test-file src shared-lib unrelated manifest new-file one-test}

here=$(cd "$(dirname "$0")" && pwd)
mono="$here/.work/mono"
logs="$here/.work/logs"
[ -d "$mono" ] || { echo "run bench/gen.sh first" >&2; exit 1; }
mkdir -p "$logs"

dag() {
  if [ "$RELEASE" = installed ]; then
    env ${ENGINE:+DAGGER_ENGINE=$ENGINE} dagger "$@"
  else
    env ${ENGINE:+DAGGER_ENGINE=$ENGINE} dagger --x-release="$RELEASE" "$@"
  fi
}

prune() {
  dag -m core api call engine local-cache prune >/dev/null 2>&1 ||
    dag core engine local-cache prune >/dev/null 2>&1 ||
    echo "warning: could not prune the engine cache" >&2
}

reset_fixture() {
  git -C "$mono" checkout -q -- .
  git -C "$mono" clean -qfd
}

# shortcut: the executed/cached split is read out of --progress=plain, whose
# markers are not a stable API. Confirm the two patterns against a log in
# .work/logs once per engine version, then trust the counts.
count_execs() { grep -cE 'vitest' "$1" || true; }
count_cached() { grep -iE 'vitest' "$1" | grep -ciE 'cached' || true; }

measure() { # name, extra dagger check args...
  local name=$1; shift
  local log="$logs/$VARIANT-$name.log" t0 t1 status=ok
  t0=$(gdate +%s%3N)
  (cd "$mono" && dag check --vitest --progress=plain "$@") >"$log" 2>&1 || status=fail
  t1=$(gdate +%s%3N)
  printf '| %s | %s | %s | %s | %s | %s |\n' \
    "$VARIANT" "$name" "$(( (t1 - t0) / 1000 )).$(( (t1 - t0) % 1000 ))s" \
    "$(count_execs "$log")" "$(count_cached "$log")" "$status" | tee -a "$here/RESULTS.md"
}

warm() { (cd "$mono" && dag check --vitest >/dev/null 2>&1) || true; }

edit() { printf '\n// bench edit %s\n' "$(gdate +%s%N)" >>"$mono/$1"; }

scenario() {
  case $1 in
    cold)        reset_fixture; prune;; # everything re-runs, by construction
    warm)        reset_fixture; warm;;  # nothing changed: the whole run should be cached
    test-file)   reset_fixture; warm; edit packages/pkg-1/src/f1.test.ts;;
    src)         reset_fixture; warm; edit packages/pkg-1/src/index.ts;;
    shared-lib)  reset_fixture; warm; edit packages/lib/src/index.ts;;
    unrelated)   reset_fixture; warm; edit packages/pkg-2/README.md;;
    manifest)    reset_fixture; warm; edit package.json;;
    new-file)    reset_fixture; warm
                 cp "$mono/packages/pkg-1/src/f1.test.ts" "$mono/packages/pkg-1/src/added.test.ts";;
    one-test)    reset_fixture; prune;;
    *) echo "unknown scenario: $1" >&2; return 1;;
  esac
}

[ -f "$here/RESULTS.md" ] || printf '| variant | scenario | wall | vitest spans | cached | status |\n| --- | --- | --- | --- | --- | --- |\n' >"$here/RESULTS.md"

for name in $SCENARIOS; do
  for _ in $(seq 1 "$REPEAT"); do
    scenario "$name"
    if [ "$name" = one-test ]; then
      measure "$name" --vitest-test='pkg-1 file 1 > case 1'
    else
      measure "$name"
    fi
  done
done

reset_fixture
echo "logs: $logs"
