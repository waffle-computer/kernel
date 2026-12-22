#!/bin/bash
# How long until the second tab works, the prototype and today's runtime in turns, one engine per job. Runs through job.sh:
# job.sh bench times-ENGINE 400 -- 'bash lab/tabs/times.sh ENGINE [ROUNDS]'
engine=$1 rounds=${2:-3}
main=${TABS_CHECKOUT:?a checkout of the kernel}
echo "load $(cut -d' ' -f1-3 /proc/loadavg)"
run() { bun lab/tabs/handover.ts "$engine" "$rounds" "$@"; }
for turn in 1 2; do
  if [ "$engine" = firefox ]; then
    for side in "" "$main"; do
      TABS_MAIN=$side run close reload
      TABS_MAIN=$side TABS_OWN_PROCESSES=1 run kill
    done
    continue
  fi
  run close kill reload
  TABS_MAIN=$main run close kill reload
done
echo "load $(cut -d' ' -f1-3 /proc/loadavg)"
