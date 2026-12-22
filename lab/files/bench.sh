#!/usr/bin/env bash
# bench.sh PART: one group of timings, one engine after another, with its own scratch directory.
set -u
cd "$(dirname "$0")"
scratch=$(mktemp -d /work/tmp/rf-XXXXXX)
export TMPDIR=$scratch
trap 'rm -rf "$scratch"' EXIT
case $1 in
  opfs-files) bun run.ts --page opfs --label files --arg '{"share":"files"}' ;;
  opfs-commits) bun run.ts --page opfs --label commits --arg '{"share":"commits"}' ;;
  opfs-ram-disk)
    ram=$(mktemp -d /dev/shm/rf-XXXXXX)
    trap 'rm -rf "$scratch" "$ram"' EXIT
    bun run.ts --page opfs --label files-ramdisk --profiles "$ram" --arg '{"share":"files"}'
    bun run.ts --page opfs --label commits-ramdisk --profiles "$ram" --arg '{"share":"commits","budget":10000}' ;;
  copies) bun run.ts --page sab --label copies ;;
  calls) bun run.ts --page calls --label "${2:-main}" --arg '{"budget":5000}' ;;
  engine) bun run.ts --page engine --label main ;;
  flushes) bun run.ts --page opfs --label syncs --preload /work/tmp/rf-synccount.so --arg '{"share":"commits","budget":3000}' ;;
  *) echo "unknown part $1"; exit 2 ;;
esac
