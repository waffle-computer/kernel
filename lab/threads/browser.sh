#!/bin/bash
# Build the test guests, then run a script of the lab with them. Usage: browser.sh SCRIPT.ts [ARGUMENT]...
out=$(mktemp -d /work/tmp/redesign-threads-XXXXXX)
trap 'rm -rf "$out"' EXIT
"$(dirname "$0")/../../packages/waffle/tests/kernel/guests/threads/build.sh" "$out" || exit 1
LAB_GUESTS=$out bun "$@"
