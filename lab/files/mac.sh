#!/bin/zsh
# Correctness on ARM, one engine at a time. Runs on the Mac from its own folder, inside a queue slot.
cd "$(dirname "$0")"
mkdir -p tmp out
export TMPDIR=$PWD/tmp
for page in race crash; do
  ~/.bun/bin/bun run.ts --page $page --out out --label arm64 --timeout-s 100 --arg "${MAC_ARG:-{\}}" ${=MAC_ENGINES:+--engines $MAC_ENGINES}
done
rm -rf tmp
