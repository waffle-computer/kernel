#!/bin/bash
# Build the test guests, then type-check the lab and run every known case under Bun. All at once. LAB_GUESTS, LAB_SYSROOT and
# LAB_PREPARE say where the other guests, Waffle's libc and the tool that prepares programs are.
out=$(mktemp -d /work/tmp/redesign-threads-XXXXXX)
trap 'rm -rf "$out"' EXIT
mkdir "$out/guests"
packages/waffle/tests/kernel/guests/threads/build.sh "$out/guests"
export LAB_GUESTS=$out/guests
node_modules/.bin/tsc --noEmit -p lab/threads/tsconfig.json 2>&1 | grep -v "^lab/home/scoreboard" > "$out/tsc" &
bun packages/waffle/tests/kernel/check.ts > "$out/cases" 2>&1 &
bun lab/threads/check.ts git > "$out/git" 2>&1 &
bun lab/threads/check.ts threads > "$out/threads" 2>&1 &
wait
for part in tsc cases git threads; do
  echo "== $part"
  cut -c "1-${WIDTH:-500}" "$out/$part" | tail -c "${SHOW:-20000}"
done
