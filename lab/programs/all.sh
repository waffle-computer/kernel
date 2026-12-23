#!/bin/bash
# All cases, in parts that run at the same time. Usage: all.sh OUT_DIR [dash|bash]
set -u
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
part() { timeout 100 bun "$here/check.ts" "$2" "$3" >"$1/$3-$4.txt" 2>&1; }
for shell in ${2:-dash bash}; do
  part "$1" awk,b2sum,cat,cksum,clear,cmp,cp,cut,date,dd,diff,echo,env,find,hostctl,init,btop "$shell" 1 &
  part "$1" dash,grep,head,jq,ls,md5sum,mkdir,mv,nl,rm,rg,rg-threads,sed,seq,sleep "$shell" 2 &
  part "$1" sort,sum,tail,tar,touch,tr,uniq,wc,which,xargs,git,sha1sum,sha224sum,sha256sum,sha384sum,sha512sum "$shell" 3 &
  part "$1" python "$shell" 4 &
  wait
done
part "$1" bash bash 5
tail -qn 1 "$1"/*.txt | grep -c right
grep -h ' right' "$1"/*.txt
