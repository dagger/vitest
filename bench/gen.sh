#!/usr/bin/env bash
# Generate the synthetic pnpm-workspace monorepo the benchmark measures.
#   PKGS=8 FILES=4 TESTS=5 ./bench/gen.sh
set -euo pipefail

PKGS=${PKGS:-8}
FILES=${FILES:-4}
TESTS=${TESTS:-5}
VITEST=${VITEST:-4.1.12}
MODULE=${MODULE:-../../..}

here=$(cd "$(dirname "$0")" && pwd)
mono="$here/.work/mono"

rm -rf "$mono"
mkdir -p "$mono/packages/lib/src"

cat >"$mono/pnpm-workspace.yaml" <<'EOF'
packages:
  - "packages/*"
# pnpm refuses a version published more recently than its minimum release age,
# which fails the install for whatever vitest the benchmark pins.
minimumReleaseAge: 0
EOF

# The same setting for the pnpm versions that read it from .npmrc.
cat >"$mono/.npmrc" <<'EOF'
minimum-release-age=0
EOF

cat >"$mono/package.json" <<EOF
{
  "name": "bench-mono",
  "private": true,
  "type": "module",
  "devDependencies": { "vitest": "$VITEST" }
}
EOF

cat >"$mono/dagger.toml" <<EOF
[modules.vitest]
source = "$MODULE"
EOF

cat >"$mono/packages/lib/package.json" <<EOF
{
  "name": "@bench/lib",
  "private": true,
  "type": "module",
  "main": "src/index.ts",
  "exports": { ".": "./src/index.ts" }
}
EOF

cat >"$mono/packages/lib/src/index.ts" <<'EOF'
export const scale = 2
export function amplify(n: number): number {
  return n * scale
}
EOF

for p in $(seq 1 "$PKGS"); do
  dir="$mono/packages/pkg-$p"
  mkdir -p "$dir/src"

  cat >"$dir/package.json" <<EOF
{
  "name": "@bench/pkg-$p",
  "private": true,
  "type": "module",
  "dependencies": { "@bench/lib": "workspace:*" },
  "devDependencies": { "vitest": "$VITEST" }
}
EOF

  cat >"$dir/vitest.config.ts" <<'EOF'
import { defineConfig } from "vitest/config"

export default defineConfig({ test: { environment: "node" } })
EOF

  cat >"$dir/src/index.ts" <<EOF
export const id = $p
export function sum(a: number, b: number): number {
  return a + b
}
EOF

  # Only pkg-2 gets an untested file, for the "unrelated edit" scenario.
  [ "$p" = 2 ] && printf 'bench package 2\n' >"$dir/README.md"

  for f in $(seq 1 "$FILES"); do
    {
      printf 'import { describe, expect, it } from "vitest"\n'
      printf 'import { amplify } from "@bench/lib"\n'
      printf 'import { id, sum } from "./index.js"\n\n'
      printf 'describe("pkg-%s file %s", () => {\n' "$p" "$f"
      for t in $(seq 1 "$TESTS"); do
        printf '  it("case %s", () => {\n' "$t"
        printf '    expect(sum(id, %s)).toBe(id + %s)\n' "$t" "$t"
        printf '    expect(amplify(%s)).toBe(%s)\n' "$t" "$((t * 2))"
        printf '  })\n'
      done
      printf '})\n'
    } >"$dir/src/f$f.test.ts"
  done
done

# A lockfile keeps the install exec a cache hit across scenarios; without one
# pnpm re-resolves and the install cost pollutes every measurement.
if command -v pnpm >/dev/null 2>&1; then
  (cd "$mono" && pnpm install --lockfile-only --ignore-scripts >/dev/null)
else
  echo "warning: pnpm not found, no lockfile generated; installs will be less stable" >&2
fi

# A git repo: scenario resets are `git checkout`, and `--changed` experiments
# need a real history.
git -C "$mono" init -q
git -C "$mono" add -A
git -C "$mono" -c user.email=bench@dagger.io -c user.name=bench commit -qm "bench fixture"

echo "$mono ($PKGS packages, $((PKGS * FILES)) test files, $((PKGS * FILES * TESTS)) tests)"
