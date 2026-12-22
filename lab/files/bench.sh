#!/usr/bin/env bash
# bench.sh PART: one group of timings, one engine after another, with its own scratch directory.
set -u
cd "$(dirname "$0")"
scratch=$(mktemp -d /work/tmp/rf-XXXXXX)
export TMPDIR=$scratch
trap 'rm -rf "$scratch"' EXIT
case $1 in
  opfs-files) echo "measured by the limits lane" ;;
  opfs-commits) bun run.ts --page opfs --label commits --arg '{"share":"commits"}' ;;
  opfs-ram-disk)
    ram=$(mktemp -d /dev/shm/rf-XXXXXX)
    trap 'rm -rf "$scratch" "$ram"' EXIT
    bun run.ts --page opfs --label files-ramdisk --profiles "$ram" --arg '{"share":"files"}'
    bun run.ts --page opfs --label commits-ramdisk --profiles "$ram" --arg '{"share":"commits","budget":10000}' ;;
  copies) bun run.ts --page sab --label copies ;;
  calls) bun run.ts --page calls --label "${2:-main}" --arg '{"budget":5000}' ;;
  many) bun run.ts --page many --label "${2:-main}" ;;
  engine) bun run.ts --page engine --label main ;;
  flushes) bun run.ts --page opfs --label syncs --preload /work/tmp/rf-synccount.so --arg '{"share":"commits","budget":3000}' ;;
  full-*)
    # Everything a comparison needs, in one engine and one session: mine, today's engine, then today's main and unkernel.
    engine=${1#full-}
    # The scoreboard's Chromium, so that both sides of the comparison run in the same version.
    export LAB_CHROMIUM=chromium_headless_shell-1255
    rm -rf "/work/reports/waffle-kernel/process-redesign/files/raw/board-$engine"
    bun run.ts --page calls --engines "$engine" --label full --arg '{"budget":4000}'
    bun run.ts --page engine --engines "$engine" --label full --arg '{"budget":5000}'
    cd /work/reports/waffle-speed/harness-scoreboard/board
    WAFFLE_PROGRAMS_TAG=programs-v0.0.43 PLAYWRIGHT_BROWSERS_PATH=/work/cache/ms-playwright bun run.ts \
      --checkout /work/worktrees/waffle/redesign-files --out "/work/reports/waffle-kernel/process-redesign/files/raw/board-$engine" \
      --engines "$engine" --targets waffle-opfs,waffle-memory,unkernel --cases copy200,walk,rg --phases timing --samples 6 ;;
  *) echo "unknown part $1"; exit 2 ;;
esac
