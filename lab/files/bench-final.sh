#!/usr/bin/env bash
# bench-final.sh: the last timings in one job, one engine after another. In each engine my options, today's engine and
# the scoreboard's main and unkernel run in one session. OPFS is on a RAM disk here, because the drive was congested:
# these numbers show what the code costs, and opfs-commits-* and calls-main-* show what the drive adds.
set -u
cd "$(dirname "$0")"
here=$PWD
raw=/work/reports/waffle-kernel/process-redesign/files/raw
scratch=$(mktemp -d /work/tmp/rf-XXXXXX)
ram=$(mktemp -d /dev/shm/rf-XXXXXX)
export TMPDIR=$scratch LAB_CHROMIUM=chromium_headless_shell-1255
trap 'rm -rf "$scratch" "$ram"' EXIT
for engine in ${1:-firefox webkit chromium}; do
  cd "$here"
  timeout 200 bun run.ts --page calls --engines "$engine" --label final --profiles "$ram" --arg '{"budget":4000}'
  timeout 120 bun run.ts --page engine --engines "$engine" --label final --profiles "$ram" --arg '{"budget":5000}'
  cd /work/reports/waffle-speed/harness-scoreboard/board
  WAFFLE_PROGRAMS_TAG=programs-v0.0.43 PLAYWRIGHT_BROWSERS_PATH=/work/cache/ms-playwright timeout 300 bun run.ts \
    --checkout /work/worktrees/waffle/redesign-files --out "$raw/board-final-$engine" --engines "$engine" \
    --targets waffle-memory,unkernel --cases copy200,walk,rg --phases timing --samples 6
done
cd "$here"
timeout 200 bun run.ts --page many --label final
