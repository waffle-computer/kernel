#!/usr/bin/env bash
# all.sh ENGINE [VERSION] [SECONDS]: every check of the joined prototype in one engine, three at a time, with one version of
# the calls in core/. `all.sh unit` runs the types, the store's tests and the contract test, which need no files from elsewhere.
set -u
cd "$(dirname "$0")/../../.."
export TMPDIR=${TMPDIR:-/work/tmp}
engine=${1:?an engine, or unit}
export LAB_FIVE=${2:-general}
seconds=${3:-30}
out=$(mktemp -d "$TMPDIR/core-all-XXXXXX")
trap 'rm -rf "$out"' EXIT
declare -a names commands
add() { names+=("$1"); shift; commands+=("$(printf '%q ' "$@")"); }
if [[ $engine == unit ]]; then
  add store bash lab/files/check.sh unit
  add contract bun lab/combined/core/contract.ts "$LAB_FIVE"
  add handover bun lab/combined/handover.ts
  add types bash -c "! node_modules/.bin/tsc -p lab/combined --noEmit | grep -v ^lab/home/scoreboard"
else
  # Without a browser too, but they need the programs.
  [[ $engine == chromium ]] && add scripts bun lab/combined/check.ts && add mistakes bun lab/combined/mistakes.ts
  add store bash lab/files/check.sh browsers "$engine"
  add contract bun lab/combined/core/contract-browser.ts "$engine" "$LAB_FIVE"
  add correct bun lab/combined/correct.ts "$engine"
  for way in busy stages checked park; do add "kills-$way" bun lab/combined/kills.ts "$engine" "$seconds" "$way"; done
  add crash bun lab/combined/crash.ts "$engine" "$seconds"
  add abuse bun lab/combined/abuse.ts "$engine"
fi
run() {
  local started=$SECONDS
  eval "timeout -k 5 $LIMIT ${commands[$1]}" > "$out/$1" 2>&1
  local code=$?
  echo "== $engine ${names[$1]}: $([[ $code == 0 ]] && echo ok || echo "FAILED, exit $code"), $((SECONDS - started)) s"
  if [[ $code == 0 ]]; then cut -c1-400 "$out/$1" | tail -14; else cut -c1-3000 "$out/$1" | tail -60; fi
  echo "$code" > "$out/$1.code"
}
LIMIT=400
for i in "${!names[@]}"; do
  while (( $(jobs -rp | wc -l) >= 3 )); do wait -n; done
  run "$i" &
done
wait
bad=0
for i in "${!names[@]}"; do [[ $(cat "$out/$i.code" 2>/dev/null) == 0 ]] || { bad=1; echo "$engine ${names[$i]} failed"; }; done
exit $bad
