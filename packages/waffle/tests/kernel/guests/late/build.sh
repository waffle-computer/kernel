#!/bin/sh
# Build `late.c`, and `held.c` with threads, into the cache, with the C library that the lab's programs have. Usage: build.sh PREPARE.wasm
export PATH=$HOME/.local/share/mise/shims:$PATH
set -e
cd "$(dirname "$0")/../../../../../.."
cache=/work/cache/waffle-redesign
library=$cache/libc-543e86e4b4c8a5a2be25f1c524b51611776c6343
bun packages/waffle/tests/kernel/guests/combined/build.ts packages/waffle/tests/kernel/guests/late/late.c "$library/sysroot/wasm32-wasip1" "${1:-$PWD/packages/waffle/interrupt/wafflify-prepare.wasm}" "$cache/late/guests/late.wasm"
bun packages/waffle/tests/kernel/guests/threads/build.ts packages/waffle/tests/kernel/guests/late/held.c "$cache/threads/pack/sysroot" "${1:-$PWD/packages/waffle/interrupt/wafflify-prepare.wasm}" "$cache/late/guests/held.wasm"
