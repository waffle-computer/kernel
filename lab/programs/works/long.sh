#!/usr/bin/env bash
# A long script as people write them: options, functions, arrays, text, files, traps, and a report at the end.
set -euo pipefail
shopt -s nullglob extglob
readonly ROOT=${1:?where} COUNT=${2:-60}
declare -A seen=() total=()
declare -a names=() failed=()
log() { printf '%s\n' "$*" >>"$ROOT/log"; }
die() { echo "error: $*" >&2; exit 1; }
clean() { local status=$?; rm -rf "${ROOT:?}/tmp"; log "end $status"; }
trap clean EXIT
mkdir -p "$ROOT"/{in,out,tmp}

slug() { local s=${1,,}; s=${s//+([^a-z0-9])/-}; s=${s#-}; echo "${s%-}"; }
field() { local IFS=:; local -a parts=($1); echo "${parts[$2]}"; }
repeat() { local s=; for ((n = 0; n < $2; n++)); do s+=$1; done; echo "$s"; }

for ((i = 1; i <= COUNT; i++)); do
  name=$(slug "Item No. $i / Group $((i % 7))")
  names+=("$name")
  cat >"$ROOT/in/$name.txt" <<X
name: $name
group: $((i % 7))
size: $((i * 37 % 101))
$(repeat "text $i " $((i % 5 + 1)))
X
done
log "made ${#names[@]}"

while IFS= read -r file; do
  base=${file##*/}; base=${base%.txt}
  group='' size=''
  while IFS=': ' read -r key value; do
    case $key in
    group) group=$value ;;
    size) size=$value ;;
    esac
  done <"$file"
  [[ $group =~ ^[0-6]$ && $size =~ ^[0-9]+$ ]] || { failed+=("$base"); continue; }
  seen[$group]=$((${seen[$group]:-0} + 1))
  total[$group]=$((${total[$group]:-0} + size))
  sed -e 's/text/TEXT/g' -e '/^size/d' "$file" | tr a-z A-Z >"$ROOT/tmp/$base"
  sum=$(cksum <"$ROOT/tmp/$base" | cut -d' ' -f1)
  mv "$ROOT/tmp/$base" "$ROOT/out/$sum-$base"
done < <(find "$ROOT/in" -name '*.txt' | sort)

for group in $(printf '%s\n' "${!seen[@]}" | sort -n); do
  printf 'group %d: %3d files, %5d bytes, mean %s\n' "$group" "${seen[$group]}" "${total[$group]}" "$(awk -v a="${total[$group]}" -v b="${seen[$group]}" 'BEGIN { printf "%.2f", a / b }')"
done
largest=$(for f in "$ROOT"/out/*; do echo "$(wc -c <"$f") ${f##*/}"; done | sort -rn | head -n 3 | tr -s ' ')
echo "$largest"
( set +e; false; echo "inner $?" )
if ! (die "expected") 2>"$ROOT/err"; then read -r line <"$ROOT/err"; echo "$line"; fi
x=$(field "a:b:c d:e" 2); echo "$x ${#x} ${x^^}"
wait_for=(); for j in 1 2 3; do (exit "$j") & wait_for+=($!); done
for pid in "${wait_for[@]}"; do wait "$pid" || echo "job ended with $?"; done
diff <(printf '%s\n' "${names[@]}" | sort) <(find "$ROOT/in" -name '*.txt' | sed 's/.*\///; s/\.txt$//' | sort) && echo "names agree"
echo "failed ${#failed[@]}, $(wc -l <"$ROOT/log" | tr -d ' ') log lines, $(ls "$ROOT/out" | wc -l | tr -d ' ') files"
