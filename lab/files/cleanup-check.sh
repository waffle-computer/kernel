#!/usr/bin/env bash
# cleanup-check.sh [ENGINES]: a run that ends by itself, one that runs out of time, and one that is stopped from outside
# together with its browser. All of them must have stored something and must leave nothing.
set -u
cd "$(dirname "$0")"
mkdir -p out
export TMPDIR=${TMPDIR:-/work/tmp}
engines=${1:-chromium firefox webkit}
run() { # name, seconds of its own, volume, engine
  exec bun run.ts --page volume --engines "$4" --out out --label "cleanup-$1" --timeout-s "$2" --arg "{\"shapes\":[\"$3\"],\"checkpointAt\":262144}" > "out/cleanup-$1-$4.txt" 2>&1
}
export -f run
stopped() { # engine
  setsid bash -c 'run stopped 60 "50,000" "$1"' _ "$1" &
  local group=$!
  for _ in {1..300}; do grep -q started "out/cleanup-stopped-$1.txt" 2>/dev/null && break; sleep 0.2; done
  sleep 3
  kill -TERM -- "-$group"
  wait "$group"
}
rm -f out/cleanup-stopped-*.txt out/volume-cleanup-*.json
for engine in $engines; do
  (run ends 60 "64 MiB" "$engine") &
  (run late 4 "50,000" "$engine") &
  stopped "$engine" &
done
wait
ENGINES=$engines bun -e '
let bad = 0
for (const [name, why] of [["ends", undefined], ["late", "timed out"], ["stopped", "stopped by SIGTERM"]]) for (const engine of process.env.ENGINES.split(" ")) {
  const { stored, failed } = await Bun.file(`out/volume-cleanup-${name}-${engine}.json`).json().catch(() => ({ failed: "no result" }))
  const isRight = stored?.removed.length > 0 && stored.left.length === 0 && (why ? failed?.startsWith(why) : !failed)
  if (!isRight) bad = 1
  console.log(isRight ? "ok" : "WRONG", name, engine, JSON.stringify(stored), String(failed).slice(0, 200))
}
process.exit(bad)'
