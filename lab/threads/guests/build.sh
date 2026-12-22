#!/bin/bash
# Put all test guests into a directory: those of LAB_GUESTS, and the ones of this folder, which it builds. Usage: build.sh OUT
export LAB_SYSROOT=${LAB_SYSROOT:-$PACK/sysroot} LAB_PREPARE=${LAB_PREPARE:-$PACK/wafflify-prepare.wasm}
here=$(dirname "$0")
cp "$LAB_GUESTS"/*.wasm "$1"
bun "$here/build.ts" "$here/threads.c" "$LAB_SYSROOT" "$LAB_PREPARE" "$1/threads.wasm" & parts=$!
for name in jsguest costs; do bun "$here/../../combined/guests/build.ts" "$here/$name.c" "$LAB_SYSROOT" "$LAB_PREPARE" "$1/$name.wasm" & parts="$parts $!"; done
for part in $parts; do wait "$part" || exit 1; done
cp "$1/costs.wasm" "$1/costs-lane.wasm"  # The same under a name that runs behind a lane.
