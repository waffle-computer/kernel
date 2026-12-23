# quick.sh: types and the tests of the import code, side by side. For a build server.
export LAB_PROGRAMS=/work/cache/waffle-redesign/release-43
t=$(mktemp -d)
part() { local name=$1; shift; timeout 400 "$@" > $t/$name 2>&1; echo "== $name $?" >> $t/$name; }
for p in combined isolation terminals threads files late; do part types-$p bunx tsc --noEmit -p lab/$p/tsconfig.json & [ $p = terminals ] && wait; done
wait
part once bun test --timeout 60000 lab/isolation/once.test.ts &
part units bun test --timeout 60000 packages/waffle/tests/kernel/abi/today/requests.test.ts packages/waffle/tests/kernel/worker/memory.test.ts packages/waffle/tests/kernel/worker/leftover.test.ts lab/abi &
part threaded bun lab/isolation/threaded.ts &
wait
part hostile bun lab/isolation/hostile.ts &
part check bun packages/waffle/tests/kernel/check.ts &
part reads bun lab/isolation/fuzz.ts 1 40 40 reads &
part worker bun lab/isolation/fuzz.ts 1 40 40 worker &
wait
for f in $t/*; do echo "######## $(basename $f)"; grep -v "^right\|^(pass)\|^seed\|scoreboard" $f | cut -c1-600 | tail -n 70; done
rm -r $t
