#!/usr/bin/env bash
# check.sh unit | browsers [ENGINES]: types and unit tests, or the race and crash tests of each engine, side by side.
set -u
cd "$(dirname "$0")"
mkdir -p out
export TMPDIR=${TMPDIR:-/work/tmp}
declare -A job
if [[ $1 == unit ]]; then
  ../../node_modules/.bin/tsc -p . > out/types.txt 2>&1 & job[types]=$!
  for file in test/*.test.ts; do name=$(basename "$file" .test.ts); bun test "$file" > "out/$name.txt" 2>&1 & job[$name]=$!; done
fi
engines=
[[ $1 == browsers ]] && engines=${2:-chromium firefox webkit}
for engine in $engines; do
  bun run.ts --page crash --engines "$engine" --timeout-s 110 --out out --label "${LABEL:-x64}" > "out/crash-$engine.txt" 2>&1 & job[crash-$engine]=$!
  bun kill-browser.ts "$engine" 6 out > "out/kill-$engine.txt" 2>&1 & job[kill-$engine]=$!
  bun run.ts --page race --engines "$engine" --timeout-s 110 --out out --label "${LABEL:-x64}" > "out/race-$engine.txt" 2>&1 & job[race-$engine]=$!
done
bad=0
for name in "${!job[@]}"; do
  wait "${job[$name]}" || { bad=1; echo "$name FAILED"; grep -v "^$" "out/$name.txt" | tail -45; continue; }
  echo "$name ok: $(grep -h "^seed\| pass$" "out/$name.txt" | tr "\n" ";")"
done
exit $bad
