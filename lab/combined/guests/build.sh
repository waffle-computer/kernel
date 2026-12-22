#!/bin/sh
# Build the C test programs into the cache, against its own copy of the sysroot. Usage: build.sh
export PATH=$HOME/.local/share/mise/shims:$PATH
set -e
cd "$(dirname "$0")/../../.."
cache=/work/cache/waffle-redesign
build() { bun lab/combined/guests/build.ts "$1" "$cache/sysroot" "$PWD/packages/waffle/interrupt/wafflify-prepare.wasm" "$cache/guests/$2"; }
build lab/home/guests/guest.c guest.wasm
build lab/combined/guests/files.c files.wasm
build lab/combined/guests/proc.c proc.wasm
build lab/combined/guests/memory.c memory.wasm
build lab/combined/guests/execs.c execs.wasm
build lab/combined/guests/vforks.c vforks.wasm
