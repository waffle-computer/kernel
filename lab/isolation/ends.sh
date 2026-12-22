#!/usr/bin/env bash
# Everything of `combined` and `files` that ends Workers, browsers and disks in the middle of their work, in one engine.
# Usage, at the root of the checkout: LAB_PLAYWRIGHT=... bash lab/isolation/ends.sh ENGINE. Exit status: how many parts failed.
engine=$1 lab=lab/combined out=$(mktemp -d "${TMPDIR:-/tmp}/ends-XXXXXX")
trap 'rm -rf "$out"' EXIT
part() { # NAME LIMIT COMMAND...
  local name=$1 limit=$2 status
  shift 2
  timeout "$limit" "$@" >"$out/$name.txt" 2>&1
  status=$?
  { echo "== $name: exit $status"; tail -c 2500 "$out/$name.txt"; echo; } >"$out/$name.done"
  cat "$out/$name.done"
}
(part kills 240 bun $lab/kills.ts "$engine" 10 stages busy checked park; part contract 200 bun $lab/core/contract-browser.ts "$engine") &
(part crash 120 bun $lab/crash.ts "$engine" 25; part abuse 120 bun $lab/abuse.ts "$engine"; part gone 200 bun $lab/gone.ts "$engine") &
part store 300 bash lab/files/check.sh browsers "$engine" &
wait
grep -h "^==" "$out"/*.done
exit "$(cat "$out"/*.done | grep -c "^== .*: exit [1-9]")"
