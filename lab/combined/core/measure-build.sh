#!/usr/bin/env bash
# measure-build.sh OUT PROTOTYPE_COMMIT: what measure.ts takes. OUT/new has this checkout with all versions, OUT/prototype that
# commit with prototype.patch, which only lets a measurement repeat calls. Both get the same programs.
set -euo pipefail
cd "$(dirname "$0")/../../.."
out=${1:?where to} commit=${2:?a commit}
export LAB_GUESTS=$out/guests LAB_WAFFLIFY=${LAB_WAFFLIFY:-$PWD/packages/waffle/interrupt/wafflify.wasm}
cache=/work/cache/waffle-redesign
library=$cache/libc-543e86e4b4c8a5a2be25f1c524b51611776c6343
rm -rf "$out/new" "$out/prototype" "$out/guests"
mkdir -p "$out/guests" "$out/prototype/source"
cp "$library"/guests/*.wasm "$out/guests/"
bun lab/combined/guests/build.ts lab/core-rust/guests/core.c "$library/sysroot/wasm32-wasip1" "${LAB_PREPARE:-$PWD/packages/waffle/interrupt/wafflify-prepare.wasm}" "$out/guests/core.wasm"
bun lab/core-rust/build.ts
echo "${NEW_COMMIT:-$(git rev-parse HEAD)}" > commit.txt
trap 'rm -f commit.txt' EXIT
bun lab/combined/freeze.ts "$PWD/lab" "$out/new"
git archive "$commit" lab packages package.json | tar x -C "$out/prototype/source"
patch -d "$out/prototype/source" -p1 < lab/combined/core/prototype.patch
mkdir -p "$out/prototype/source/lab/combined/core"
cp lab/combined/core/repeat.ts "$out/prototype/source/lab/combined/core/"
echo "$commit" > "$out/prototype/source/commit.txt"
ln -s "$PWD/node_modules" "$out/prototype/source/node_modules"
bun lab/combined/freeze.ts "$out/prototype/source/lab" "$out/prototype"
rm -rf "$out/prototype/source"
