#!/usr/bin/env bash
# bench-volume.sh [ENGINES]: volumes of 64 MiB, 1 GiB and 50,000 files, with this commit and with the log that kept
# contents (round 1), in one session. Both run the same page. One engine and one volume at a time.
set -u
cd "$(dirname "$0")"
OLD=c9cb03c06
NEW=${NEW:-$(git rev-parse HEAD)}
scratch=$(mktemp -d /work/tmp/rfv-XXXXXX)
trap 'rm -rf "${scratch:?}"' EXIT
mkdir "$scratch/tmp"
export TMPDIR=$scratch/tmp
for which in "$OLD" "$NEW"; do
  mkdir "$scratch/$which"
  git archive "$which" . | tar -x -C "$scratch/$which"
  ln -s "$(readlink -f ../../node_modules)" "$scratch/$which/node_modules"
  git show "$NEW:./src/bench/volume-page.ts" > "$scratch/$which/src/bench/volume-page.ts"
  git show "$NEW:./src/bench/volume-worker.ts" > "$scratch/$which/src/bench/volume-worker.ts"
done
run() { # code, label, engine, page, seconds, arg
  (cd "$scratch/$1" && timeout $(($5 + 40)) bun run.ts --page "$4" --engines "$3" --label "$2" --timeout-s "$5" --arg "$6")
}
for engine in ${1:-chromium firefox webkit}; do
  for size in "64 MiB" "1 GiB" "50,000"; do
    name=$(tr -dc '[:alnum:]' <<< "$size")
    run "$NEW" "new-$name" "$engine" volume 110 "{\"shapes\":[\"$size\"],\"checkpointAt\":262144}"
    # It rewrites the whole volume from time to time, and 1 GiB took longer than the 110 s there are.
    [[ $size == "1 GiB" ]] || run "$OLD" "old-$name" "$engine" volume 110 "{\"shapes\":[\"$size\"]}"
  done
  run "$NEW" round2-new "$engine" calls 60 '{"budget":2500}'
  run "$OLD" round2-old "$engine" calls 60 '{"budget":2500}'
done
