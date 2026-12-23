#!/bin/zsh
# Runs on the Mac as one queue job: every part in turn, each with its own time limit, log and result file. The parts that can
# take a page down come last. Usage: mac-batch.sh
here=${0:A:h}
export TMPDIR=$here/t LAB_DIST=$here/dist LAB_PROGRAMS=$here/programs LAB_PLAYWRIGHT=$here/playwright-core/index.mjs
mkdir -p $TMPDIR $here/raw $here/logs
code=0
# Browsers of a part that was cut off are found by their profile, which is under this directory.
part() {
  local limit=$1 name=$2 script=$3; shift 3
  local start=$SECONDS
  /usr/bin/timeout -k 5 $limit ~/.bun/bin/bun $here/dist/run-$script.js "$@" > $here/logs/$name.txt 2>&1
  local result=$?
  [[ $result -ne 0 ]] && code=1
  pkill -f "$here/t/"
  echo "$name exit $result after $((SECONDS - start)) s"
}
engines=(chromium firefox webkit)
for e in $engines; do part 60 correct-$e correct $e; done
for name in commands storm live; do
  for e in $engines; do part 160 $name-$e measure $e $name $here/raw/$name-$e.json; done
done
for e in chromium webkit; do part 150 alone-$e crash $e; done
for e in webkit firefox chromium; do part 100 abuse-$e measure $e abuse $here/raw/abuse-$e.json; done
exit $code
