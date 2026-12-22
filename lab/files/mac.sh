#!/bin/zsh
# mac.sh [volume]: everything this folder needs from an ARM machine, or only the larger volumes
# and the timings once more, one page and one engine at a time, inside one queue slot.
# Each run has its own time limit and output file, so a page that hangs costs only itself.
cd "$(dirname "$0")"
mkdir -p tmp out
export TMPDIR=$PWD/tmp LAB_PROGRAMS=$PWD/programs
trap 'rm -rf tmp' EXIT
page() { ~/.bun/bin/bun run.ts --page "$1" --out out --label "${LABEL:-arm64}" --timeout-s "$2" --arg "$3" > "out/$1.txt" 2>&1; cat "out/$1.txt"; }
if [[ ${1:-all} == volume ]]; then page volume 90 '{}'; LABEL=arm64-last page calls 45 '{"budget":2500}'; exit; fi
page race 60 '{}'
page crash 60 '{"rounds":15,"budgetMs":35000}'
page calls 45 '{"budget":2500}'
page many 40 '{"ms":500}'
