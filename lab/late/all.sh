#!/usr/bin/env bash
# all.sh ENGINE [SECONDS]: the checks of late files in one engine, each way at the same time.
cd "$(dirname "$0")/../.."
source lab/late/env.sh
engine=${1:?an engine}
out=$(mktemp -d "${TMPDIR:-/work/tmp}/redesign-late-XXXXXX")
trap 'rm -rf "$out"' EXIT
for way in usual opfs stages park; do
  { timeout -k 5 150 bun lab/late/browser.ts "$engine" "${2:-10}" "$way" > "$out/$way" 2>&1; echo $? > "$out/$way.code"; } &
done
wait
bad=0
for way in usual opfs stages park; do
  tail -c 6000 "$out/$way"
  [[ $(cat "$out/$way.code") == 0 ]] || { bad=1; echo "$engine $way failed"; }
done
exit $bad
