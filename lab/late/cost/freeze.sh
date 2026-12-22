#!/usr/bin/env bash
# freeze.sh OUT COMMIT [EDIT]: build that commit's lab for `measure.ts`, with the programs beside it. OUT must not exist.
# EDIT is a command that changes something in it first, to see what a part of the change costs.
set -euo pipefail
cd "$(dirname "$0")/../../.."
source lab/late/env.sh
out=${1:?where to} commit=$(git rev-parse "${2:?a commit}")
mkdir "$out"
source=$(mktemp -d /work/tmp/redesign-late-XXXXXX)
trap 'rm -rf "${source:?}"' EXIT
git archive "$commit" lab packages package.json | tar x -C "$source"
[[ -n ${3:-} ]] && (cd "$source" && bash -euo pipefail -c "$3")
bun lab/late/cost/ready.ts "$source/lab"
echo "$commit" > "$source/commit.txt"
ln -s "$PWD/node_modules" "$source/node_modules"
LAB_GUESTS=/work/cache/waffle-redesign/late/cost-guests bun lab/combined/freeze.ts "$source/lab" "$out"
echo "$out is $commit"
