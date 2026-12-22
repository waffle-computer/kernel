#!/usr/bin/env bash
# check.sh unit | browsers [ENGINES]: types and unit tests, or the race and crash tests of each engine, side by side.
# check.sh repeat: the runs that once hung, again and again, four at a time.
# check.sh flushes: which system calls each engine's flush() makes on Linux.
set -u
cd "$(dirname "$0")"
mkdir -p out
export TMPDIR=${TMPDIR:-/work/tmp}
declare -A job
if [[ $1 == unit ]]; then
  timeout -k 5 120 ../../node_modules/.bin/tsc -p . > out/types.txt 2>&1 & job[types]=$!
  for name in kill room loads owner disk records; do timeout -k 5 90 bun test --timeout 60000 "test/$name.test.ts" > "out/$name.txt" 2>&1 & job[$name]=$!; done
  for seed in 1 2 3 4 5 6 7 8; do timeout -k 5 110 bun test --timeout 100000 -t "seed $seed," test/random.test.ts > "out/random-$seed.txt" 2>&1 & job[random-$seed]=$!; done
fi
if [[ $1 == flushes ]]; then
  cc -shared -fPIC -O2 -o out/sync-count.so src/bench/sync-count.c -ldl || exit 1
  for engine in chromium firefox webkit; do
    bun run.ts --page opfs --engines "$engine" --out out --label syncs --preload "$PWD/out/sync-count.so" --arg '{"share":"commits","budget":3000}' > "out/flushes-$engine.txt" 2>&1 & job[flushes-$engine]=$!
  done
fi
if [[ $1 == repeat ]]; then
  thrice() { for turn in 1 2 3; do bun run.ts --page "$1" --engines "$2" --timeout-s 100 --out out --label "again-$turn-$3" || return 1; done; }
  for slot in 1 2 3; do thrice crash firefox $slot > "out/again-crash-$slot.txt" 2>&1 & job[again-crash-$slot]=$!; done
  thrice race webkit 1 > out/again-race-1.txt 2>&1 & job[again-race-1]=$!
fi
engines=
[[ $1 == browsers ]] && engines=${2:-chromium firefox webkit}
for engine in $engines; do
  bun run.ts --page crash --engines "$engine" --timeout-s 110 --out out --label "${LABEL:-x64}" > "out/crash-$engine.txt" 2>&1 & job[crash-$engine]=$!
  bun run.ts --page lost --engines "$engine" --timeout-s 110 --out out --label "${LABEL:-x64}" > "out/lost-$engine.txt" 2>&1 & job[lost-$engine]=$!
  bun kill-browser.ts "$engine" 6 out > "out/kill-$engine.txt" 2>&1 & job[kill-$engine]=$!
  bun run.ts --page race --engines "$engine" --timeout-s 110 --out out --label "${LABEL:-x64}" > "out/race-$engine.txt" 2>&1 & job[race-$engine]=$!
done
bad=0
for name in "${!job[@]}"; do
  wait "${job[$name]}" || { bad=1; echo "$name FAILED"; grep -v "^$" "out/$name.txt" | tail -45; continue; }
  echo "$name ok: $(grep -h "^seed\| pass$" "out/$name.txt" | tr "\n" ";")"
done
exit $bad
