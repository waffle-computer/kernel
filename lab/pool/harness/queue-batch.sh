#!/bin/sh
# Runs batches/PLAN.json as one PC job: queue-batch.sh <light|bench> <plan> [batch.ts options]
set -e
class=$1 plan=$2
shift 2
export TMPDIR=/work/tmp/rpool
cd "$(dirname "$0")/../../.."
exec bun /work/heavy-runner/current/run.js --class "$class" --net loopback "rpool-$plan" -- \
  bun lab/pool/harness/batch.ts "lab/pool/harness/batches/$plan.json" /work/reports/waffle-kernel/process-redesign/pool/raw "$@"
