#!/bin/bash
# Build the test guests, then run the faults. LAB_GUESTS, LAB_SYSROOT and LAB_PREPARE say where the other guests, Waffle's libc and the
# tool that prepares programs are. Usage: all.sh unit | all.sh ENGINE [NUMBER OR PART OF A NAME]...
here=$(dirname "$0")
out=$(mktemp -d "${LAB_SCRATCH:-/work/tmp}/redesign-faults-XXXXXX")
trap 'rm -rf "$out"' EXIT
"$here/../../packages/waffle/tests/kernel/guests/faults/build.sh" "$out" > /dev/null || exit 1
export LAB_GUESTS=$out
engine=$1; shift
if [ "$engine" != unit ]; then bun "$here/browser.ts" "$engine" "$@"; exit; fi
node_modules/.bin/tsc --noEmit -p "$here/tsconfig.json" 2>&1 | grep -v "^lab/home/scoreboard" & types=$!
bun "$here/check.ts" "$@"
bad=$?
wait $types && exit 1
exit $bad
