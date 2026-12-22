#!/bin/bash
# Type-check the lab, run every known case under Bun, and the ones with `git`. All at once.
out=$(mktemp -d /work/tmp/redesign-threads-XXXXXX)
trap 'rm -rf "$out"' EXIT
node_modules/.bin/tsc --noEmit -p lab/threads/tsconfig.json > "$out/tsc" 2>&1 &
bun lab/combined/check.ts > "$out/cases" 2>&1 &
TRACE=$GIT_TRACE bun lab/threads/check.ts > "$out/git" 2>&1 &
wait
for part in tsc cases git; do
  echo "== $part"
  tail -c "${SHOW:-7000}" "$out/$part"
done
