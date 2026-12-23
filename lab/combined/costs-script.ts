/** Twenty files, each through its own short pipeline, four at a time, as `make -j4` would. */
export const BUILD = `mkdir -p src out; for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do seq $i 20000 >src/$i; done
for i in 1 5 9 13 17; do for j in 0 1 2 3; do n=$((i+j)); (cat src/$n | sort -r >/dev/null; sort -r src/$n | head -n 1000 | sha256sum >out/$n) & done; wait; done; cat out/* | wc -l; rm -r src out`
