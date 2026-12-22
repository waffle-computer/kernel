#!/usr/bin/env bash
# frozen.sh COMMIT OUT: a build of one commit, for `cost.ts` and `ab.ts`, where builds take turns.
set -eu
commit=$(git rev-parse "$1")
out=$2
export LAB_WAFFLIFY=${LAB_WAFFLIFY:-$PWD/packages/waffle/interrupt/wafflify.wasm}
rm -rf "$out/src" "$out/dist" "$out/programs"
mkdir -p "$out/src"
git archive "$commit" lab packages | tar -x -C "$out/src"
echo "$commit" > "$out/src/commit.txt"
bun "$out/src/lab/combined/freeze.ts" "$out/src/lab" "$out"
rm -rf "$out/src"
