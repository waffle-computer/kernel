#!/bin/bash
# `back.ts` in some engines and with both placements at the same time, on a build server, from the worktree that `back-main.sh` tells of.
# Usage: back.sh OUT_DIR ENGINE...
# Two settings take a part of the repair out, and try only the way back. With LAB_UNREPAIRED=late the step-2 store says
# nothing of contents that come later. With LAB_UNREPAIRED=programs it leaves the new kernel's programs in the volume.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
source lab/late/env.sh
both=/work/cache/waffle-redesign/both
export LAB_PROGRAMS=$both/programs LAB_SCRATCH=${LAB_SCRATCH:-/work/tmp} MAIN_ROOT=$PWD/packages/waffle
out=$1
shift
mkdir -p "$out"
dist=$(mktemp -d "$LAB_SCRATCH/move-back-dist-XXXXXX")
trap 'rm -rf "${dist:?}"' EXIT
bash lab/move/back-main.sh || exit 1
placements=(marked image)
if [[ -n ${LAB_UNREPAIRED:-} ]]; then
  export LAB_ONLY_BACK=1
fi
if [[ ${LAB_UNREPAIRED:-} == late ]]; then
  sed -i 's/return this.typeOf(ino) === FileType.FILE \&\& this.store.isElsewhere(ino)/return false/' lab/move/store-driver.ts
  grep -q 'this.store.isElsewhere(ino)$' lab/move/store-driver.ts && exit 1
  sed -i 's/^const DROPS_PROGRAMS = true/const DROPS_PROGRAMS = false/' lab/move/saved-volume.ts
  placements=(image)
fi
if [[ ${LAB_UNREPAIRED:-} == programs ]]; then
  placements=(marked)
  sed -i 's/^const DROPS_PROGRAMS = true/const DROPS_PROGRAMS = false/' lab/move/saved-volume.ts
  grep -q '^const DROPS_PROGRAMS = true' lab/move/saved-volume.ts && exit 1
fi
bun lab/move/back.ts build "$dist" || exit 1
failed=0
pids=()
for engine in "$@"; do
  for placement in "${placements[@]}"; do
    file=$out/$engine-$placement.jsonl
    : >"$file"
    timeout 280 bun lab/move/back.ts "$engine" "$dist" "$file" "$placement" 2>&1 | cut -c1-1500 &
    pids+=($!)
  done
done
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
exit $failed
