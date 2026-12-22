#!/usr/bin/env bash
# ended.sh ENGINE [SECONDS]: Workers that end inside one of the calls in core/, at any store of a change. Once another
# Worker kills them there, once the call itself traps, and once the stack runs out somewhere.
set -u
cd "$(dirname "$0")/../../.."
engine=${1:?an engine} seconds=${2:-30}
bad=0
LAB_INSIDE=1500 bun lab/combined/kills.ts "$engine" "$seconds" stages & kills=$!
bun lab/combined/core/traps.ts "$engine" traps "$seconds" & traps=$!
bun lab/combined/core/traps.ts "$engine" stacks "$seconds" & stacks=$!
for job in $kills $traps $stacks; do wait "$job" || bad=1; done
exit $bad
