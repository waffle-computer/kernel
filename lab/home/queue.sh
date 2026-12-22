#!/bin/bash
# Usage: queue.sh CLASS LABEL SCRIPT ARGS...   Runs a frozen script through the machine's job queue.
export PATH=$HOME/.local/share/mise/shims:$PATH TMPDIR=/work/tmp/wh LAB_DIST=${LAB_DIST:-/work/tmp/wh/dist}
class=$1 label=$2 script=$3; shift 3
exec bun /work/heavy-runner/current/run.js --class "$class" --net loopback "home-$label" -- bun "$LAB_DIST/run-$script.js" "$@"
