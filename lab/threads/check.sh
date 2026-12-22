#!/bin/bash
# Build the test guest, then type-check the lab and run every known case under Bun. All at once. LAB_GUESTS, LAB_SYSROOT and
# LAB_PREPARE say where the other guests, Waffle's libc and the tool that prepares programs are.
out=$(mktemp -d /work/tmp/redesign-threads-XXXXXX)
trap 'rm -rf "$out"' EXIT
mkdir "$out/guests" && cp "$LAB_GUESTS"/*.wasm "$out/guests"
bun lab/threads/guests/build.ts lab/threads/guests/threads.c "$LAB_SYSROOT" "$LAB_PREPARE" "$out/guests/threads.wasm" || exit 1
export LAB_GUESTS=$out/guests
node_modules/.bin/tsc --noEmit -p lab/threads/tsconfig.json > "$out/tsc" 2>&1 &
bun lab/combined/check.ts > "$out/cases" 2>&1 &
bun lab/threads/check.ts git > "$out/git" 2>&1 &
bun lab/threads/check.ts threads > "$out/threads" 2>&1 &
wait
for part in tsc cases git threads; do
  echo "== $part"
  tail -c "${SHOW:-9000}" "$out/$part"
done
