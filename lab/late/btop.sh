#!/bin/bash
# `btop` on a screen on both kernels at the same time. Usage: btop.sh ENGINE OUT_DIR
set -u
cd "$(dirname "$0")/../.." || exit 1
source lab/late/env.sh
both=/work/cache/waffle-redesign/both
export LAB_SCRATCH=${LAB_SCRATCH:-/work/tmp} LAB_PROGRAMS=$both/programs
mkdir -p "$2"
for side in new main; do timeout 120 bun lab/late/btop.ts "$1" $side $both/dist "$2/$1-$side.json" 2>&1 | cut -c1-900 & done
wait
