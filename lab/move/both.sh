#!/bin/bash
# Some cases of `both.ts` on a build server or the PC. Usage: both.sh ENGINE new|main|today OUT_DIR
# `today` is main with the released programs. The cases go to SHARES browsers at the same time, 4 unless it is set.
# With LAB_WORKERS=4 the new kernel starts with four Workers instead of one.
set -u
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../.." || exit 1
source lab/late/env.sh
export LAB_SCRATCH=${LAB_SCRATCH:-/work/tmp}
both=/work/cache/waffle-redesign/both
engine=$1 side=$2 out=$3
shares=${SHARES:-4}
mkdir -p "$out"
export LAB_PROGRAMS=$both/programs
kernel=$side plain=()
if [[ $side == today ]]; then
  export LAB_PROGRAMS=/work/cache/waffle-redesign/release-43
  kernel=main plain=(plain)
fi
failed=0
pids=()
for ((share = 1; share <= shares; share++)); do
  file=$out/$engine-$side${LAB_WORKERS:+-workers}-$share.jsonl
  : >"$file"
  timeout 170 bun lab/move/both.ts "$engine" "$kernel" "$both/dist" "$file" "$share/$shares" "${plain[@]}" 2>&1 | grep -v ' console ' | cut -c1-900 &
  pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
exit $failed
