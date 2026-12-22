#!/usr/bin/env bash
# cleanup-check.sh: a run that ends by itself, one that runs out of time and one that is stopped from outside, in each
# engine. All of them must have stored something and must leave nothing.
set -u
cd "$(dirname "$0")"
mkdir -p out
export TMPDIR=${TMPDIR:-/work/tmp}
run() { # name, seconds until a SIGTERM, seconds of its own, volume, engine
  timeout "$2" bun run.ts --page volume --engines "$5" --out out --label "$1" --timeout-s "$3" --arg "{\"shapes\":[\"$4\"],\"checkpointAt\":262144}" > "out/$1-$5.txt" 2>&1
}
for engine in chromium firefox webkit; do
  run cleanup-ends 100 60 "64 MiB" "$engine" &
  run cleanup-late 60 6 "50,000" "$engine" &
  run cleanup-stopped 12 60 "50,000" "$engine" &
done
wait
bun -e '
let bad = 0
for (const [name, why] of [["ends", undefined], ["late", "timed out"], ["stopped", "stopped by SIGTERM"]]) for (const engine of ["chromium", "firefox", "webkit"]) {
  const { stored, failed } = await Bun.file(`out/volume-cleanup-${name}-${engine}.json`).json()
  const isRight = stored?.removed.length > 0 && stored.left.length === 0 && (why ? failed?.startsWith(why) : !failed)
  if (!isRight) bad = 1
  console.log(isRight ? "ok" : "WRONG", name, engine, JSON.stringify(stored), String(failed).slice(0, 200))
}
process.exit(bad)'
