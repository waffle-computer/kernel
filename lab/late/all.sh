#!/usr/bin/env bash
# all.sh ENGINE [SECONDS]: the checks of late files and of several file systems in one engine, each way at the same time.
# `all.sh unit`: those that need no browser.
cd "$(dirname "$0")/../.."
source lab/late/env.sh
engine=${1:?an engine, or unit}
seconds=${2:-10}
out=$(mktemp -d "${TMPDIR:-/work/tmp}/redesign-late-XXXXXX")
trap 'rm -rf "$out"' EXIT
types() { ! node_modules/.bin/tsc -p lab/late --noEmit | grep -v ^lab/home/scoreboard; }
if [[ $engine == unit ]]; then
  ways=(types cases tests)
else
  ways=(usual opfs stages tight park)
fi
check() {
  case $1 in
    types) types ;;
    cases) timeout -k 5 150 bun lab/late/check.ts ;;
    tests) timeout -k 5 300 bun test lab/late ;;
    *) timeout -k 5 150 bun lab/late/browser.ts "$engine" "$seconds" "$1" ;;
  esac
}
for way in "${ways[@]}"; do
  { check "$way" > "$out/$way" 2>&1; echo $? > "$out/$way.code"; } &
done
wait
bad=0
for way in "${ways[@]}"; do
  tail -c 6000 "$out/$way"
  [[ $(cat "$out/$way.code") == 0 ]] || { bad=1; echo "$engine $way failed"; }
done
exit $bad
