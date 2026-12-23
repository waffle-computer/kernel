#!/bin/bash
# Freeze lab/ now, then run a shell command inside that copy through the PC's runner. Usage: job.sh CLASS LABEL [LIMIT_S] -- COMMAND
# Output goes to $OUT, /work/tmp/redesign-tabs-out unless it is set.
set -e
export PATH=$HOME/.local/share/mise/shims:$PATH PLAYWRIGHT_BROWSERS_PATH=/work/cache/ms-playwright
checkout=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
class=$1 label=$2 limit=170; shift 2
[ "$1" = -- ] || { limit=$1; shift; }
shift
export OUT=${OUT:-/work/tmp/redesign-tabs-out}
mkdir -p "$OUT"
snap=$(mktemp -d /work/tmp/redesign-tabs-XXXXXX)
trap 'rm -rf "${snap:?}"' EXIT
cp -a --reflink=auto "$checkout/lab" "$snap/lab"
git -C "$checkout" describe --always --dirty --abbrev=12 >"$snap/commit.txt"
for name in packages node_modules package.json tsconfig.json; do ln -s "$checkout/$name" "$snap/$name"; done
cd "$snap"
bun /work/heavy-runner/current/run.js --class "$class" --net loopback "tabs-$label" -- env TMPDIR=/work/tmp OUT="$OUT" LAB_COMMIT="$(cat commit.txt)" timeout "$limit" bash -c "$*" 2>&1
