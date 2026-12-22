#!/bin/bash
# The nine cases, and what one Worker must lose, on the prototype and on current main, in one session per engine.
# Usage: job.sh FROZEN_LAB CHECKOUT OUTDIR ENGINE...
lab=$1 checkout=$2 out=$3; shift 3
export PATH=$HOME/.local/share/mise/shims:$PATH PLAYWRIGHT_BROWSERS_PATH=/work/cache/ms-playwright
exec 9>/work/tmp/wh/one-engine.lock
flock 9
code=0
for engine in "$@"; do
  bun "$lab/home/scoreboard/board/run.ts" --out "$out" --checkout "$checkout" --engines "$engine" --phases timing --samples "${SAMPLES:-5}" \
    --targets "${TARGETS:-home,home-second,waffle-memory,waffle-opfs}" --cases clear1,clear20,ext20,pmin,pdata,loop50k,create200,copy200,walk,sha,cpu4,loop4 9>&- || code=1
done
exit $code
