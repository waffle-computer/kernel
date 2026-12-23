#!/usr/bin/env bash
# `first-commands.ts`, or another script like it, on a build server, with programs prepared as in a release. Usage: first-commands.sh ENGINE PAGES [SCRIPT [ARGUMENT]]
pack=/work/tmp/wcomb-pack F=libc-543e86e4b4c8a5a2be25f1c524b51611776c6343
export PATH=$HOME/.local/share/mise/shims:$PATH LAB_PROGRAMS=$pack/$F/programs-all LAB_GUESTS=$pack/$F/guests-joined LAB_WAFFLIFY=$pack/wafflify.wasm LAB_BUN_SOURCE=$pack/bun-source LAB_PLAYWRIGHT=$pack/playwright-core/index.mjs LAB_PYTHON_MODULES=$pack/python-stdlib.tgz LAB_FORK_TOOL=$pack/fork-modules LAB_SYSROOT=$pack/sysroot LAB_PREPARE=$pack/wafflify-prepare.wasm TMPDIR=/work/tmp LAB_CORE_MODULES=$PWD/lab/core-rust/out
out=$PWD/first-out
mkdir -p "$out"
git rev-parse HEAD >commit.txt
frozen=$(mktemp -d /work/tmp/core-rust-first-XXXXXX)
trap 'rm -rf "${frozen:?}"' EXIT
bun lab/combined/pack.ts packed --lists lab/programs/fork-lists/libc-543e86e4 >"$out/pack.txt" 2>&1 || { tail -20 "$out/pack.txt"; exit 2; }
LAB_PROGRAMS=$PWD/packed bun lab/combined/freeze.ts "$PWD/lab" "$frozen" || exit 2
uptime
timeout 900 bun "lab/core-rust/${3:-first-commands}.ts" "$1" "$out/$1.jsonl" "$2" "$frozen" $4; code=$?
uptime
exit $code
