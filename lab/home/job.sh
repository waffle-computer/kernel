#!/bin/bash
# Run frozen measuring parts for one engine, one engine at a time on this machine. Usage: job.sh ENGINE OUTDIR PART...
engine=$1 out=$2; shift 2
exec 9>/work/tmp/wh/one-engine.lock
flock 9
code=0
for part in "$@"; do bun "$LAB_DIST/run-measure.js" "$engine" "$part" "$out/$part-$engine.json" 9>&- || code=1; done
exit $code
