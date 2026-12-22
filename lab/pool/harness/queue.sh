#!/bin/sh
# Queues one lab job: queue.sh <light|bench> <label> <page> <out name> [run.ts options]
set -e
class=$1 label=$2 page=$3 out=$4
shift 4
export TMPDIR=/work/tmp/rpool
cd "$(dirname "$0")/../../.."
exec bun /work/heavy-runner/current/run.js --class "$class" --net loopback "rpool-$label" -- \
  bun lab/pool/harness/run.ts "lab/pool/$page" --out "/work/reports/waffle-kernel/process-redesign/pool/raw/$out.json" "$@"
