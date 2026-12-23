#!/bin/bash
# The times in `/proc`: the tables, and main's C programs that read them. Usage: times.sh OUT_DIR
set -u
cd "$(dirname "$0")/../.." || exit 1
source lab/late/env.sh
export LAB_WASI_LIBC=/work/cache/waffle-redesign/late/wasi-libc-tests
mkdir -p "$1"
timeout 60 bun test lab/late/times.test.ts lab/combined/kernel >"$1/tables.txt" 2>&1 &
BUN_OPTIONS=--preload=$PWD/lab/terminals/main-c.ts timeout 120 bun lab/move/run.ts --json "$1/c.jsonl" libc-proc libc-proc-threads libc-clock-parity pipe-reads libc-process >"$1/c.txt" 2>&1 &
wait
tail -n 12 "$1/tables.txt" "$1/c.txt"
