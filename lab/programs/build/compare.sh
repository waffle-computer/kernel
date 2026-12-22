#!/bin/bash
# compare.sh ENGINE,... ROUNDS COUNT WORK,... NAME=DIRECTORY...: the same works with several builds of the programs in turn, on the new kernel.
# A directory holds only the programs that differ from the release. Results go to $OUT.
set -euo pipefail
engines=$1 rounds=$2 count=$3 works=$4; shift 4
released=${LAB_PROGRAMS:?}
sets=$(mktemp -d "${TMPDIR:-/work/tmp}/redesign-programs-XXXXXX")
trap 'rm -rf "${sets:?}"' EXIT
for build in "$@"; do
  mkdir "$sets/${build%%=*}"
  cp -s "$released"/* "$sets/${build%%=*}/"
  [ "${build#*=}" = "$released" ] || cp -sf "${build#*=}"/*.wasm "$sets/${build%%=*}/"
done
for ((round = 0; round < rounds; round++)); do
  for engine in ${engines//,/ }; do
    for build in "$@"; do
      BUILD=${build%%=*} LAB_PROGRAMS=$sets/${build%%=*} bun lab/programs/works-run.ts "$engine" new "$OUT" "$count" "$works" "${WAY:-memory}"
    done
  done
done
