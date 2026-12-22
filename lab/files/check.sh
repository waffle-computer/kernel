#!/usr/bin/env bash
# Type check and unit tests side by side. Run from a fresh checkout by the shared job runner.
set -u
cd "$(dirname "$0")"
../../node_modules/.bin/tsc -p . & types=$!
bun test test & tests=$!
wait $types; a=$?
wait $tests; b=$?
echo "types $a, tests $b"
exit $((a + b))
