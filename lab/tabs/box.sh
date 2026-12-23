#!/bin/bash
# Run a command on a build server in a fresh copy of this checkout. Usage: box.sh LABEL COMMAND
# What the lab needs beside the checkout is in $pack, on every server. Results go to out/ there, and come back to $OUT.
export PATH=$HOME/.local/share/mise/shims:$PATH
pack=/work/cache/waffle-redesign/tabs-pack label=$1 command=$2 back=${OUT:-/work/tmp/redesign-tabs-out}
cd "$(dirname "$0")/../.." && mkdir -p "$back"
got=tabs-out-$label
~/.agents/skills/machine-fleet/scripts/build-box.sh --on box --class browser --net loopback --get "$got" "tabs-$label" -- env \
  LAB_PROGRAMS=$pack/programs LAB_GUESTS=$pack/guests LAB_WAFFLIFY=$pack/wafflify.wasm LAB_PLAYWRIGHT=$pack/playwright-core/index.mjs \
  TMPDIR=/work/tmp OUT="$got" bash -c "mkdir -p $got; $command" 2>&1 | grep -v "is waiting"
[ ! -d "$got" ] || { cp -r "$got"/. "$back"/ && rm -r "${got:?}"; }
