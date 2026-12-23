#!/bin/bash
# Put the test guests of LAB_GUESTS and those of this folder into a directory. Usage: build.sh OUT
here=$(dirname "$0")
cp "$LAB_GUESTS"/*.wasm "$1"
bun "$here/../../threads/guests/build.ts" "$here/faults.c" "$LAB_SYSROOT" "$LAB_PREPARE" "$1/faults.wasm" & one=$!
# Nobody prepares a program from outside.
bun "$here/../../combined/guests/build.ts" "$here/plain.c" "$LAB_SYSROOT" - "$1/plain.wasm" & two=$!
wait $one && wait $two
