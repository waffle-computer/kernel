# without.sh: puts back the import code from before each repair, one after the other, and says which tests fail then. For a
# copy of the checkout, whose files it changes. A test may stand still without its repair, so each run has a limit.
before=caff1d5c7505dc28ee52afd7486387527efed5d3
bad=0
try() {
  local name=$1; shift
  for f in "$@"; do cp $f $f.new; git show $before:$f > $f; done
  judge "$name"
  for f in "$@"; do mv $f.new $f; done
}
edit() {
  cp $3 $3.new; sed -i "$2" $3
  cmp -s $3 $3.new && echo "nothing to change in $3" && bad=$((bad + 1))
  judge "$1"
  mv $3.new $3
}
judge() {
  timeout -s KILL 60 bun test --timeout 20000 lab/isolation/once.test.ts packages/waffle/tests/kernel/lane/lane-end.test.ts > without.txt 2>&1
  local code=$?
  echo "== without $1: exit $code"
  grep "^(fail)\|^error: Cannot\|SyntaxError\|is not a function" without.txt | sort -u | cut -c1-160
  [ $code = 0 ] && bad=$((bad + 1))
}
try "the repair of write" packages/waffle/kernel/calls/imports.ts
# These two go together, since the limit of a path has moved from one to the other.
try "the repairs of poll and of requests to start programs" packages/waffle/kernel/abi/imports.ts packages/waffle/kernel/abi/exec-request.ts
try "the repair of requests to start programs" packages/waffle/kernel/abi/exec-request.ts
# These have functions or parameters now that were not there, so only the repair itself goes.
edit "the copy of a path for open and stat" 's/isShared ? paths.take(view, at, length) : view/view/; s/isShared ? 0 : at/at/; s/isShared ? TEXT_LIMIT : limit/limit/; s/= paths.take(view, at, length)$/= view/; s/path.getUint8(0)/path.getUint8(at)/; s/TEXT_LIMIT, dir, 0,/limit, dir, at,/' lab/combined/core/fast.ts
edit "taking back the bytes of a disturbed read" 's/if ((attempt as unknown) === this.copyOut) this.takeBack(b as Uint8Array, result)//' lab/files/src/shared/shared-store.ts
edit "the lock for a read that others can look at" 's/^    this.readMode = ReadMode.LOCK$//' lab/files/src/shared/shared-store.ts
try "the repairs of times" lab/terminals/event-calls.ts
try "the repairs of addresses" lab/terminals/socket-calls.ts
try "the repair of a lane's end" packages/waffle/kernel/lane/caller.ts
try "a limit for mkfifo" lab/terminals/fifo-calls.ts
try "a limit for watches" lab/terminals/watch-calls.ts
try "a limit for statfs" packages/waffle/kernel/threads/imports.ts
try "a limit for access" packages/waffle/kernel/abi/today/released.ts
# The same for whole programs: with the old write, both lists have a case that does harm.
cp packages/waffle/kernel/calls/imports.ts new.txt; git show $before:packages/waffle/kernel/calls/imports.ts > packages/waffle/kernel/calls/imports.ts
for list in hostile threaded; do
  timeout -s KILL 300 bun lab/isolation/$list.ts > without.txt 2>&1
  echo "== the old write, $list.ts:"
  grep -A 2 "^WRONG\|harmless$" without.txt | cut -c1-300
  grep -q "^WRONG" without.txt || bad=$((bad + 1))
done
mv new.txt packages/waffle/kernel/calls/imports.ts
echo "$bad repairs that no test misses"
exit $bad
