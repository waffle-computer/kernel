#!/usr/bin/env bash
# bench-during.sh ENGINE: whether a second Worker can read while the first is in flush(), and what a small change waits
# for while 1 GiB, and while 50,000 files, are written.
set -u
cd "$(dirname "$0")"
bun run.ts --page during --engines "$1" --label "${LABEL:-x64}" --timeout-s 60
large="1 GiB"
# WebKit gives a site 1,000 MiB on Linux.
[[ $1 == webkit ]] && large="768 MiB"
for size in "$large" "50,000"; do
  bun run.ts --page volume --engines "$1" --label "causes-$(tr -dc '[:alnum:]' <<< "$size")" --timeout-s 110 --arg "{\"shapes\":[\"$size\"],\"checkpointAt\":262144}"
done
