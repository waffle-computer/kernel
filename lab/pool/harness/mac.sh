#!/bin/bash
# Freeze the lab, send it to the Mac and run jobs there, one after the other under its queue.
# mac.sh push            copies the lab
# mac.sh batch PLAN SECONDS   runs batches/PLAN.json as one job and fetches the result of every part
# mac.sh SECONDS NAME PAGE [run.ts options]   runs one job and fetches raw/mac-NAME.json
set -euo pipefail
export PATH=$HOME/.local/share/mise/shims:$PATH
here=$(cd "$(dirname "$0")" && pwd)
far=/Users/shaul/bench.noindex/redesign-pool
raw=/work/reports/waffle-kernel/process-redesign/pool/raw
if [[ $1 == push ]]; then
  stage=$(mktemp -d /work/tmp/rpool/push-XXXXXX)
  trap 'rm -rf "$stage"' EXIT
  bun "$here/freeze.ts" "$stage/lab"
  cp -rL /work/projects/platform/node_modules/.bun/playwright-core@1.63.0/node_modules/playwright-core "$stage/playwright-core"
  tar -cf "$stage/push.tar" -C "$stage" lab playwright-core
  mesh ssh mac -- zsh -lc "mkdir -p $far"
  mesh cp "$stage/push.tar" "mac:$far/push.tar" >/dev/null
  # Waiting jobs of this lab pick up the new copy; a running one must not lose its files.
  mesh ssh mac -- zsh -lc "cd $far && if ~/.bun/bin/bun ~/.agents/skills/machine-fleet/scripts/mac-queue.ts status | grep -q '\"holder\":{[^}]*redesign-pool'; then echo 'one of our jobs is running' >&2; exit 1; fi; \
    rm -rf next old && mkdir next old && tar xf push.tar -C next && rm push.tar && \
    { [ ! -e lab ] || mv lab playwright-core old/; } && mv next/lab next/playwright-core . && rm -rf next old && cat lab/commit.txt"
  exit
fi
if [[ $1 == batch ]]; then
  plan=$2 expected=$3 code=0
  mesh ssh mac -- zsh -lc "mkdir -p $far/t $far/raw && ~/.bun/bin/bun ~/.agents/skills/machine-fleet/scripts/mac-queue.ts run --lane redesign-pool --thread redesign-pool \
    --task 'Warm Worker prototype: batch $plan' --expected-seconds $expected --wait-seconds 14000 --timeout-seconds $((expected * 3)) -- \
    /usr/bin/env TMPDIR=$far/t LAB_FROZEN=$far/lab LAB_PLAYWRIGHT=$far/playwright-core/index.mjs /Users/shaul/.bun/bin/bun $far/lab/batch.js $far/lab/batches/$plan.json $far/raw" || code=$?
  for out in $(jq -r '.[].out' "$here/batches/$plan.json"); do
    mesh cp "mac:$far/raw/$out.json" "$raw/$out.json" >/dev/null || echo "no result: $out" >&2
  done
  exit $code
fi
expected=$1 name=$2 page=$3
shift 3
args=$(printf '%q ' "$@")
code=0
mesh ssh mac -- zsh -lc "mkdir -p $far/t $far/raw && ~/.bun/bin/bun ~/.agents/skills/machine-fleet/scripts/mac-queue.ts run --lane redesign-pool --thread redesign-pool \
  --task 'Warm Worker prototype: $name' --expected-seconds $expected --wait-seconds 7000 --timeout-seconds $((expected * 3)) -- \
  /usr/bin/env TMPDIR=$far/t LAB_FROZEN=$far/lab LAB_PLAYWRIGHT=$far/playwright-core/index.mjs /Users/shaul/.bun/bin/bun $far/lab/run.js $page --out $far/raw/mac-$name.json $args" || code=$?
mesh cp "mac:$far/raw/mac-$name.json" "$raw/mac-$name.json" >/dev/null
exit $code
