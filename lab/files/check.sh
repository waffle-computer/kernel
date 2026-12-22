#!/usr/bin/env bash
# Types, unit tests and the race tests of the named engines, side by side. For the shared job runner.
set -u
cd "$(dirname "$0")"
mkdir -p out
export TMPDIR=${TMPDIR:-/work/tmp}
declare -A job
../../node_modules/.bin/tsc -p . > out/types.txt 2>&1 & job[types]=$!
bun test test > out/tests.txt 2>&1 & job[tests]=$!
for engine in ${1:-chromium firefox webkit}; do
  bun run.ts --page crash --engines "$engine" --timeout-s 110 --out out --label "${LABEL:-x64}" > "out/crash-$engine.txt" 2>&1 & job[crash-$engine]=$!
  bun run.ts --page race --engines "$engine" --timeout-s 110 --out out --label "${LABEL:-x64}" > "out/race-$engine.txt" 2>&1 & job[race-$engine]=$!
done
bad=0
for name in "${!job[@]}"; do
  wait "${job[$name]}" || { bad=1; echo "$name FAILED"; tail -15 "out/$name.txt"; continue; }
  echo "$name ok"
done
exit $bad
