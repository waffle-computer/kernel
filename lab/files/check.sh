#!/usr/bin/env bash
# check.sh unit | browsers [ENGINES]: types and unit tests, or the race and crash tests of each engine, side by side.
# check.sh full: a browser whose storage quota ends, and one on a disk of 200 MiB that is really full.
# check.sh repeat: the runs that once hung, again and again, four at a time.
# check.sh flushes: which system calls each engine's flush() makes on Linux.
set -u
cd "$(dirname "$0")"
mkdir -p out
export TMPDIR=${TMPDIR:-/work/tmp}
declare -A job
if [[ $1 == unit ]]; then
  # Bun reads the settings of the folder where it starts, and these are the lab's.
  export BUN_OPTIONS=--config=$(cd ../.. && pwd)/bunfig.toml
  timeout -k 5 120 ../../node_modules/.bin/tsc -p . > out/types.txt 2>&1 & job[types]=$!
  for name in lock sleep kill room loads owner disk records given-up faults trouble tree checksum handle tree-room names volume-file limits maps versions node-reader source gather order torn-root root-owners sync-marks; do timeout -k 5 240 bun test --timeout 100000 "test/$name.test.ts" > "out/$name.txt" 2>&1 & job[$name]=$!; done
  for seed in 1 2 3 4 5 6 7 8 9 10 11; do timeout -k 5 240 bun test --timeout 200000 -t "seed $seed," test/random.test.ts > "out/random-$seed.txt" 2>&1 & job[random-$seed]=$!; done
fi
if [[ $1 == flushes ]]; then
  cc -shared -fPIC -O2 -o out/sync-count.so src/bench/sync-count.c -ldl || exit 1
  for engine in chromium firefox webkit; do
    bun run.ts --page opfs --engines "$engine" --out out --label syncs --preload "$PWD/out/sync-count.so" --arg '{"share":"commits","budget":3000}' > "out/flushes-$engine.txt" 2>&1 & job[flushes-$engine]=$!
  done
fi
if [[ $1 == full ]]; then
  # The small disk is a RAM disk in a namespace of its own, so nobody else sees it and it goes away with the job.
  small_disk() { unshare --user --map-root-user --mount bash -c '
    disk=$(mktemp -d "$TMPDIR/rfd-XXXXXX") && trap "umount \"$disk\"; rmdir \"$disk\"" EXIT
    mount -t tmpfs -o size=200m none "$disk" && head -c 40M /dev/zero > "$disk/ballast" || exit 1
    bun run.ts --page full --engines "$1" --timeout-s 100 --out out --label disk --profiles "$disk" --ballast "$disk/ballast" --arg "{\"isDiskFull\":true}"' _ "$1"; }
  # WebKit has no way to set the quota, but on Linux it is 1,000 MiB anyway.
  bun run.ts --page full --engines webkit --timeout-s 110 --out out --label quota > out/full-quota-webkit.txt 2>&1 & job[full-quota-webkit]=$!
  for engine in chromium firefox; do bun run.ts --page full --engines "$engine" --timeout-s 100 --out out --label quota --quota-mib 64 > "out/full-quota-$engine.txt" 2>&1 & job[full-quota-$engine]=$!; done
  for engine in chromium firefox webkit; do small_disk "$engine" > "out/full-disk-$engine.txt" 2>&1 & job[full-disk-$engine]=$!; done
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
