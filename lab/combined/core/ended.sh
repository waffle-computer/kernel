#!/usr/bin/env bash
# ended.sh ENGINE [SECONDS]: Workers that end inside one of the five calls in TypeScript, at any store of a change. Once
# another Worker kills them there, once the call itself traps, and once the stack runs out somewhere.
set -u
cd "$(dirname "$0")/../../.."
engine=${1:?an engine} seconds=${2:-30}
export LAB_FIVE=ts-checked LAB_CORE=
bad=0
LAB_INSIDE=1500 bun lab/combined/kills.ts "$engine" "$seconds" stages & kills=$!
bun lab/core-rust/crash.ts "$engine" "$seconds" & crash=$!
LAB_FIVE=ts bun lab/core-rust/crash.ts "$engine" "$seconds" & fast=$!
for job in $kills $crash $fast; do wait "$job" || bad=1; done
exit $bad
