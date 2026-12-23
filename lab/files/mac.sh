#!/bin/zsh
# mac.sh [volume | cleanup]: everything this folder needs from an ARM machine; or only volumes of three sizes and the
# timings of single calls once more; or only whether runs clean up after themselves. One page and one engine at a time,
# inside one queue slot. Each run has its own time limit and output file, so a page that hangs costs only itself.
#
# It runs nothing that could leave the disk with less than 5 GB, and fails when WebKit still has files of these runs:
# it keeps them in the user's Library, not in the profile.
cd "$(dirname "$0")"
mkdir -p tmp out
export TMPDIR=$PWD/tmp LAB_PROGRAMS=$PWD/programs
trap 'rm -rf tmp' EXIT
trap 'exit 1' INT TERM
bad=0
WEBKIT=~/Library/WebKit/org.webkit.Playwright/WebsiteData
stored() { find "$WEBKIT" -type f -path '*/FileSystem/*' 2>/dev/null | sort; }
stored > tmp/stored-before
# The small runs need less than 1 GB, the volume of 1 GiB a little more than that, and room for the machine's owner.
has_gb() { # GB, what for
  local free=$(( $(df -k "$PWD" | awk 'NR == 2 { print $4 }') / 1000000 ))
  (( free >= $1 )) && return 0
  echo "SKIPPED $2: $free GB free, and it needs $1"
  bad=1
  return 1
}
page() { # page, seconds, arg
  has_gb 6 "$1" || return
  ~/.bun/bin/bun run.ts --page "$1" --out out --label "${LABEL:-arm64}" --timeout-s "$2" --arg "$3" > "out/$1.txt" 2>&1 || bad=1
  cat "out/$1.txt"
}
# With the code of round 1 in old/, volumes of three sizes with this code, and the smallest one with both.
OUT=$PWD/out
volume() { # folder, label, engine, arg, GB
  has_gb "$5" "$2 $3" || return
  (cd "$1" && ~/.bun/bin/bun run.ts --page volume --engines "$3" --out "$OUT" --label "$2" --timeout-s "${SECONDS_EACH:-80}" --arg "$4") > "out/volume-$2-$3.txt" 2>&1 || bad=1
  tail -c 300 "out/volume-$2-$3.txt"
}
volumes() {
  for engine in chromium firefox webkit; do
    volume . arm64-new-64MiB $engine '{"shapes":["64 MiB"],"checkpointAt":262144}' 6
    volume old arm64-old-64MiB $engine '{"shapes":["64 MiB"]}' 6
    volume . arm64-new-1GiB $engine '{"shapes":["1 GiB"],"checkpointAt":262144}' 10
    volume . arm64-new-50000 $engine '{"shapes":["50,000"],"checkpointAt":262144}' 6
  done
  LABEL=arm64-round2 page calls 45 '{"budget":2500}'
}
# A run that ends by itself, and one that is stopped in the middle of writing.
cleanup() {
  volume . arm64-cleanup webkit '{"shapes":["64 MiB"],"checkpointAt":262144}' 6
  SECONDS_EACH=1 volume . arm64-cleanup-late webkit '{"shapes":["50,000"],"checkpointAt":262144}' 6
  # The second one is meant to run out of time.
  grep -q "timed out" out/volume-arm64-cleanup-late-webkit.txt && ! grep -q "LEFT BEHIND" out/volume-arm64-cleanup*.txt && bad=0
}
everything() {
  page race 60 '{}'
  page crash 60 '{"rounds":15,"budgetMs":35000}'
  page calls 45 '{"budget":2500}'
  page many 40 '{"ms":500}'
}
case ${1:-all} in
  volume) volumes ;;
  cleanup) cleanup ;;
  *) everything ;;
esac
left=$(stored | comm -13 tmp/stored-before -)
if [[ -n $left ]]; then
  echo "LEFT BEHIND in $WEBKIT, by these runs or by somebody else's meanwhile:"
  echo "$left"
  bad=1
fi
exit $bad
