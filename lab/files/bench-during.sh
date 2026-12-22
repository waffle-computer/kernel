#!/usr/bin/env bash
# bench-during.sh ENGINE: whether a second Worker can read while the first is in flush(), and what a small change waits
# for while 1 GiB is written.
set -u
cd "$(dirname "$0")"
bun run.ts --page during --engines "$1" --label "${LABEL:-x64}" --timeout-s 60
bun run.ts --page volume --engines "$1" --label "${LABEL:-x64}-causes-1GiB" --timeout-s 110 --arg '{"shapes":["1 GiB"],"checkpointAt":262144}'
