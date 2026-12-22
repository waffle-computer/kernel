#!/bin/zsh
# Runs on the Mac under its queue: how many calls deep a program can go. Expects a build in dist4 beside it.
here=${0:A:h}
export TMPDIR=$here/t LAB_DIST=$here/dist4 LAB_PROGRAMS=$here/programs LAB_PLAYWRIGHT=$here/playwright-core/index.mjs
mkdir -p $TMPDIR $here/raw
for e in webkit firefox chromium; do /usr/bin/timeout -k 5 100 ~/.bun/bin/bun $LAB_DIST/run-depth.js $e $here/raw/depth-$e.json; done
pkill -f "$here/t/"
exit 0
