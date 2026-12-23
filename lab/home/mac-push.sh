#!/bin/bash
# Copy a frozen build, the programs and Playwright's driver to the Mac. Usage: mac-push.sh FROZEN_DIR [NAME]
set -euo pipefail
dir=/Users/shaul/bench.noindex/${2:-redesign-home}
tar=$(mktemp /work/tmp/wh/push-XXXXXX.tar)
trap 'rm -f "$tar"' EXIT
stage=$(mktemp -d /work/tmp/wh/push-XXXXXX)
trap 'rm -rf "$tar" "$stage"' EXIT
ln -s "$1" "$stage/dist"
ln -s /work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43 "$stage/programs"
ln -s /work/projects/platform/node_modules/.bun/playwright-core@1.63.0/node_modules/playwright-core "$stage/playwright-core"
cp "$(dirname "$0")"/mac-lane.sh "$(dirname "$0")"/mac-batch.sh "$stage/"
tar -chf "$tar" -C "$stage" .
mesh ssh mac -- zsh -lc "mkdir -p $dir"
mesh cp "$tar" "mac:$dir/push.tar" >/dev/null
mesh ssh mac -- zsh -lc "cd $dir && rm -rf dist programs playwright-core && tar xf push.tar && rm push.tar && ls"
