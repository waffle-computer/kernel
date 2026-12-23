#!/bin/sh
# Build the C test programs of this folder, beside copies of the prototype's own. Usage: build.sh
export PATH=$HOME/.local/share/mise/shims:$PATH
set -e
cd "$(dirname "$0")/../../../../../.."
cache=/work/cache/waffle-redesign
library=$cache/libc-543e86e4b4c8a5a2be25f1c524b51611776c6343
out=$cache/terminals/guests
mkdir -p "$out"
cp "$library"/guests/*.wasm "$out/"
for source in packages/waffle/tests/kernel/guests/terminals/*.c; do
  bun packages/waffle/tests/kernel/guests/combined/build.ts "$source" "$library/sysroot/wasm32-wasip1" "$PWD/packages/waffle/interrupt/wafflify-prepare.wasm" "$out/$(basename "$source" .c).wasm" waffle-sockets.o waffle-locks.o
done
# The same with threads, whose calls wait in another way.
WASI_SDK_PATH=/work/cache/wasi-sdk-35.0-x86_64-linux bun packages/waffle/tests/kernel/guests/threads/build.ts packages/waffle/tests/kernel/guests/terminals/writers.c "$cache/threads/pack/sysroot" "$PWD/packages/waffle/interrupt/wafflify-prepare.wasm" "$out/writers-threaded.wasm"
# A small editor as its author wrote it: https://github.com/antirez/kilo, commit 323d93b29bd8.
kilo=${KILO:-$cache/terminals/kilo.c}
bun packages/waffle/tests/kernel/guests/combined/build.ts "$kilo" "$library/sysroot/wasm32-wasip1" "$PWD/packages/waffle/interrupt/wafflify-prepare.wasm" "$out/kilo.wasm"
# A pager as its authors wrote it: https://github.com/landley/toybox, commit 6a0c0ef5eeb2, toys/pending/more.c.
cp packages/waffle/tests/kernel/guests/terminals/toys.h "$cache/terminals/more/"
bun packages/waffle/tests/kernel/guests/combined/build.ts "$cache/terminals/more/more.c" "$library/sysroot/wasm32-wasip1" "$PWD/packages/waffle/interrupt/wafflify-prepare.wasm" "$out/more.wasm"
