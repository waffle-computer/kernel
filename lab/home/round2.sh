#!/bin/bash
# The rest of the second round, one part after another: output checks, command timings, then the scoreboard.
export LAB_DIST=/work/tmp/wh/dist2
R=/work/reports/waffle-kernel/process-redesign/home/raw F=/work/tmp/wh/frozen2/lab W=/work/worktrees/waffle/redesign-home
for e in chromium firefox webkit; do bun $LAB_DIST/run-correct.js $e & done
wait
$LAB_DIST/job.sh firefox $R commands storm
$LAB_DIST/job.sh webkit $R commands storm
TARGETS=home,waffle-memory $F/home/scoreboard/job.sh $F $W $R/scoreboard2-chromium chromium
TARGETS=home,waffle-memory $F/home/scoreboard/job.sh $F $W $R/scoreboard2-webkit webkit
TARGETS=home,home-second,waffle-memory,waffle-opfs $F/home/scoreboard/job.sh $F $W $R/scoreboard2-firefox firefox
