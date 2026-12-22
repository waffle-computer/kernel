#!/bin/zsh
# mac.sh [volume]: everything this folder needs from an ARM machine, or only volumes of three sizes
# and the timings of single calls once more, one page and one engine at a time, inside one queue slot.
# Each run has its own time limit and output file, so a page that hangs costs only itself.
cd "$(dirname "$0")"
mkdir -p tmp out
export TMPDIR=$PWD/tmp LAB_PROGRAMS=$PWD/programs
trap 'rm -rf tmp' EXIT
page() { ~/.bun/bin/bun run.ts --page "$1" --out out --label "${LABEL:-arm64}" --timeout-s "$2" --arg "$3" > "out/$1.txt" 2>&1; cat "out/$1.txt"; }
# With the code of round 1 in old/, volumes of three sizes with this code, and the smallest one with both.
volume() { (cd "$1" && ~/.bun/bin/bun run.ts --page volume --engines "$3" --out "$OUT" --label "$2" --timeout-s 80 --arg "$4") > "out/volume-$2-$3.txt" 2>&1; tail -c 300 "out/volume-$2-$3.txt"; }
OUT=$PWD/out
if [[ ${1:-all} == volume ]]; then
  for engine in chromium firefox webkit; do
    volume . arm64-new-64MiB $engine '{"shapes":["64 MiB"],"checkpointAt":262144}'
    volume old arm64-old-64MiB $engine '{"shapes":["64 MiB"]}'
    volume . arm64-new-1GiB $engine '{"shapes":["1 GiB"],"checkpointAt":262144}'
    volume . arm64-new-50000 $engine '{"shapes":["50,000"],"checkpointAt":262144}'
  done
  LABEL=arm64-round2 page calls 45 '{"budget":2500}'
  exit
fi
page race 60 '{}'
page crash 60 '{"rounds":15,"budgetMs":35000}'
page calls 45 '{"budget":2500}'
page many 40 '{"ms":500}'
