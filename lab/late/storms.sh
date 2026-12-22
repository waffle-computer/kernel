#!/usr/bin/env bash
# storms.sh ENGINE TIMES [COMMIT]: only the random runs, TIMES times on two busy cores, with `storm.ts` as in COMMIT.
cd "$(dirname "$0")/../.."
source lab/late/env.sh
engine=${1:?an engine} times=${2:?how often}
[[ -n ${3:-} ]] && git show "$3:lab/late/storm.ts" > lab/late/storm.ts
bad=0
for ((i = 0; i < times; i++)); do
  timeout -k 5 150 taskset -c 0,1 bun lab/late/browser.ts "$engine" 15 usual stages 2>&1 | grep -E "storm|FAILED" | cut -c1-600
  [[ ${PIPESTATUS[0]} == 0 ]] || bad=$((bad + 1))
done
echo "$bad of $times with a failure"
exit $((bad > 0))
