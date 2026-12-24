#!/bin/sh
# Runs one shared Vitest command and indexes its report, in one exec:
#
#   vitest-run.sh <project root> <true if --bail> <report dir> <vitest command>...
#
# vitest-report.mjs and selection.json stand next to this script. It exits with
# Vitest's status, else with 1 when a selected check failed: only a run in which
# everything passed is a successful exec, which the engine keeps.
here=$(dirname "$0")
root=$1 bail=$2 out=$3
shift 3

"$@" >"$out/stdout.log" 2>"$out/stderr.log"
code=$?

# NODE_OPTIONS loads the reporter into Vitest; the helper needs none of it.
NODE_OPTIONS= node "$here/vitest-report.mjs" \
	--selection "$here/selection.json" \
	--report "$out/report.json" \
	--stdout "$out/stdout.log" \
	--stderr "$out/stderr.log" \
	--root "$root" \
	--bail "$bail" \
	--exit-code "$code" \
	--output "$out/results"
indexed=$?

[ "$code" -ne 0 ] && exit "$code"
exit "$indexed"
