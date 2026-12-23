#!/usr/bin/env bash
# programs.sh BASE: main's C test programs on this checkout and on commit BASE, and which of them end differently.
set -u
cd "$(dirname "$0")/../.."
source lab/late/env.sh
cache=/work/cache/waffle-redesign/late
export LAB_WASI_LIBC=$cache/wasi-libc-tests
out=$(mktemp -d "${TMPDIR:-/work/tmp}/redesign-late-XXXXXX")
trap 'rm -rf "${out:?}"' EXIT
mkdir "$out/base" && git archive "${1:?a commit}" lab packages package.json | tar x -C "$out/base" && ln -s "$PWD/node_modules" "$out/base/node_modules"
[[ -e packages/waffle/node_modules ]] && ln -s "$PWD/packages/waffle/node_modules" "$out/base/packages/waffle/node_modules"
run() { (cd "$1" && timeout -k 5 280 bun lab/move/run.ts --json "$out/$2.json" linux libc posix > "$out/$2.txt" 2>&1); echo "== $2: exit $?"; grep -E "^(linux|libc|posix):" "$out/$2.txt"; }
run "$PWD" now & run "$out/base" base & wait
LAB_FIXTURES=$cache/programs bun lab/move/run.ts procfs-links
bun -e '
const [now, base] = await Promise.all(["now", "base"].map(async (name) => new Map((await Bun.file(`${process.argv[1]}/${name}.json`).json()).map((row) => [row.name, row]))))
for (const [name, row] of now) if (row.verdict !== base.get(name)?.verdict || row.lines !== base.get(name)?.lines) console.log(name, `${base.get(name)?.verdict} ${base.get(name)?.lines}/${row.of} -> ${row.verdict} ${row.lines}/${row.of}`, row.note)
' "$out"
echo "== not passed now"; grep -vE "^(linux|libc|posix):|needs threads" "$out/now.txt"
