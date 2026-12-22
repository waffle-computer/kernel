#!/bin/bash
# Run check.ts on V8 through Node: node.sh [SCRIPT...]. Options are environment variables, as for check.ts.
export PATH=$HOME/.local/share/mise/shims:$PATH
out=$(mktemp -d /work/tmp/wh/node-XXXXXX)
trap 'rm -rf "$out"' EXIT
bun build "$(dirname "$0")/check.ts" --target node --outfile "$out/check.mjs" >/dev/null && sed -i 's/import.meta.main/true/' "$out/check.mjs"
timeout "${LIMIT:-30}" node "$out/check.mjs" "$@"
