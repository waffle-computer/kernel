#!/bin/zsh
# Runs on the Mac under its queue, from the directory that mac-push.sh filled. Usage: mac-lane.sh SCRIPT ENGINE... [-- PART...]
here=${0:A:h}
script=$1; shift
engines=()
while [[ $# -gt 0 && $1 != -- ]]; do engines+=($1); shift; done
[[ $# -gt 0 ]] && shift
export TMPDIR=$here/t LAB_DIST=$here/dist LAB_PROGRAMS=$here/programs LAB_PLAYWRIGHT=$here/playwright-core/index.mjs LAB_COMMIT=$(cat $here/dist/commit.txt)
mkdir -p $TMPDIR $here/raw
code=0
for engine in $engines; do
  if [[ $script == correct ]]; then ~/.bun/bin/bun $here/dist/run-correct.js $engine || code=1; continue; fi
  for part in "$@"; do ~/.bun/bin/bun $here/dist/run-measure.js $engine $part $here/raw/$part-$engine.json || code=1; done
done
exit $code
