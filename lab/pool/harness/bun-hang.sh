#!/bin/bash
# How often the shell script hangs under Bun (JavaScriptCore): bun-hang.sh RUNS "flags" ["flags" ...]
# Four runs at a time.
set -u
cd "$(dirname "$0")/.."
runs=$1; shift
out=$(mktemp -d /work/tmp/rpool/hang-XXXXXX); trap 'rm -rf "$out"' EXIT
n=0
for flags in "$@"; do
  n=$((n + 1))
  seq "$runs" | xargs -P 4 -I{} sh -c "timeout 40 bun shell/try.ts $flags --script > $out/$n-{} 2>&1"
  echo "$flags: $(grep -l HUNG "$out/$n"-* | wc -l) of $runs hung, $(grep -l 'SCRIPT OK' "$out/$n"-* | wc -l) right"
done
