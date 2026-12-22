#!/bin/sh
# Build `late.c` into the cache, with the C library that the lab's programs have. Usage: build.sh PREPARE.wasm
export PATH=$HOME/.local/share/mise/shims:$PATH
set -e
cd "$(dirname "$0")/../../.."
cache=/work/cache/waffle-redesign
library=$cache/libc-543e86e4b4c8a5a2be25f1c524b51611776c6343
bun lab/combined/guests/build.ts lab/late/guests/late.c "$library/sysroot/wasm32-wasip1" "${1:-$PWD/packages/waffle/interrupt/wafflify-prepare.wasm}" "$cache/late/guests/late.wasm"
