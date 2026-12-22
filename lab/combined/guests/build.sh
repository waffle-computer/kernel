#!/bin/sh
# Build the C test programs into the cache, with the C library that the other programs there have. Usage: build.sh
export PATH=$HOME/.local/share/mise/shims:$PATH
set -e
cd "$(dirname "$0")/../../.."
cache=/work/cache/waffle-redesign
sysroot=$cache/libc-543e86e4b4c8a5a2be25f1c524b51611776c6343/sysroot/wasm32-wasip1
for source in lab/home/guests/guest.c lab/combined/guests/*.c; do
  bun lab/combined/guests/build.ts "$source" "$sysroot" "$PWD/packages/waffle/interrupt/wafflify-prepare.wasm" "$cache/libc-543e86e4-with-bash/guests/$(basename "$source" .c).wasm"
done
