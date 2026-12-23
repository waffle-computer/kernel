#!/bin/bash
# Some cases of `both.ts` on a build server or the PC. Usage: both.sh ENGINE new|main|today OUT_DIR [WORDS]...
# `today` is main with the released programs. Every WORDS is a browser of its own, and they run at the same time.
set -u
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../.." || exit 1
source lab/late/env.sh
export LAB_SCRATCH=${LAB_SCRATCH:-/work/tmp}
both=/work/cache/waffle-redesign/both
engine=$1 side=$2 out=$3
shift 3
mkdir -p "$out"
export LAB_PROGRAMS=$both/programs
kernel=$side plain=()
if [[ $side == today ]]; then
  export LAB_PROGRAMS=/work/cache/waffle-redesign/release-43
  kernel=main plain=(plain)
fi
failed=0
pids=()
for words in "${@:-}"; do
  file=$out/$engine-$side-$(tr -c 'a-zA-Z0-9\n' _ <<<"${words:-all}").jsonl
  : >"$file"
  timeout 170 bun lab/move/both.ts "$engine" "$kernel" "$both/dist" "$file" "$words" "${plain[@]}" 2>&1 | grep -v ' console ' | cut -c1-900 &
  pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
exit $failed
