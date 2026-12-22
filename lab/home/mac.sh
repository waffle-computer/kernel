#!/bin/bash
# Run a frozen script on the Mac through its queue. Usage: [NAME=directory] mac.sh EXPECTED_SECONDS SCRIPT ENGINE... [-- PART...]
expected=$1; shift
exec mesh ssh mac -- zsh -lc "~/.bun/bin/bun ~/.agents/skills/machine-fleet/scripts/mac-queue.ts run --lane redesign-home --thread redesign-home \
  --task 'One-Worker prototype: $*' --expected-seconds $expected --wait-seconds 5400 --timeout-seconds $((expected * 3)) -- \
  /bin/zsh /Users/shaul/bench.noindex/${NAME:-redesign-home}/mac-lane.sh $*"
