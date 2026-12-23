#!/bin/sh
# Build the C test programs into the cache, with the C library that the other programs there have. Usage: build.sh
export PATH=$HOME/.local/share/mise/shims:$PATH
set -e
cd "$(dirname "$0")/../../.."
cache=/work/cache/waffle-redesign
library=$cache/libc-543e86e4b4c8a5a2be25f1c524b51611776c6343
# The last one is main's own test of process number 1.
for source in lab/home/guests/guest.c lab/combined/guests/*.c packages/waffle/tests/fixtures/pid1-boot-guest.c; do
  bun lab/combined/guests/build.ts "$source" "$library/sysroot/wasm32-wasip1" "$PWD/packages/waffle/interrupt/wafflify-prepare.wasm" "$library/guests/$(basename "$source" .c).wasm"
done
