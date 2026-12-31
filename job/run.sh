#!/bin/bash
# The old and the new test, as they are and with a Worker that tidies early, on each core.
ulimit -c 0
export PATH=$HOME/.local/share/mise/shims:$PATH WASI_SDK_PATH=/work/cache/wasi-sdk-35.0-x86_64-linux CARGO_BUILD_JOBS=3
R=$PWD; O=$R/job-results; mkdir -p $O; export CI_RELEASE_CACHE=$R/.build/release-cache LAB_CORE_MODULES=$R/.build/core-modules
timeout 900 bun install --frozen-lockfile > $O/install.txt 2>&1 || { tail -30 $O/install.txt; exit 9; }
bun run prepare:package > $O/prepare.txt 2>&1 || { tail -30 $O/prepare.txt; exit 9; }
cd packages/waffle
bun tests/kernel/fetch-programs.ts > $O/programs.env 2> $O/fetch.txt || { tail $O/fetch.txt; exit 9; }
export $(cat $O/programs.env)
timeout 1500 bun scripts/build-kernel.ts "$LAB_CORE_MODULES" > $O/core.txt 2>&1 || { tail -30 $O/core.txt; exit 9; }
T=tests/kernel/worker; N="only when the page has counted"
cp $R/job/old.test.ts $T/old.test.ts
early() { sed '/a program gets its memory only when/,/^})/ s/^  const program = host/  await Bun.sleep(30)\n&/' "$1" > "$2"; grep -c 'Bun.sleep(30)' "$2"; }
# In the new test the Worker tidies by itself first when the wait stands before the call.
sed '/a program gets its memory only when/,/^})/ s/^  const { slots } = host/  await Bun.sleep(30)\n&/' $T/outside-memory.test.ts > $T/new-early.test.ts
early $T/old.test.ts $T/old-early.test.ts
grep -c 'Bun.sleep(30)' $T/new-early.test.ts
one() { # core file times
  LAB_CORE=$1 timeout 600 bun test $T/$2.test.ts -t "$N" --rerun-each $3 > $O/$1-$2.txt 2>&1
  echo "$1 $2: exit $? $(grep -E '^ *[0-9]+ (pass|fail|skip)' $O/$1-$2.txt | tr -s ' \n' ' ')"
}
for core in typescript rust rust-checked; do
  one $core old-early 5; one $core outside-memory 30; one $core new-early 30
done
for core in typescript rust-checked; do
  LAB_CORE=$core timeout 900 bun test $T/outside-memory.test.ts > $O/whole-$core.txt 2>&1; echo "whole $core: $? $(grep -E '^ *[0-9]+ (pass|fail|skip)' $O/whole-$core.txt | tr -s ' \n' ' ')"
done
rm $T/old.test.ts $T/old-early.test.ts $T/new-early.test.ts; cd $R
timeout 1700 bun run quality > $O/quality.txt 2>&1; echo "quality: $?"; tail -5 $O/quality.txt
