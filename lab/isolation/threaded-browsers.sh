# threaded-browsers.sh ENGINE...: `threaded-browsers.ts`, and again with the write from before its repair, which has to do harm.
export LAB_PLAYWRIGHT=/work/cache/waffle-redesign/tools/playwright-core/index.mjs LAB_PROGRAMS=/work/cache/waffle-redesign/release-43
timeout 400 bun lab/isolation/threaded-browsers.ts "$@"; echo "threaded in browsers $?"
cp packages/waffle/kernel/calls/imports.ts new.txt
git show caff1d5c7505dc28ee52afd7486387527efed5d3:packages/waffle/kernel/calls/imports.ts > packages/waffle/kernel/calls/imports.ts
timeout 400 bun lab/isolation/threaded-browsers.ts "$@"; echo "the same with the old write $?"
mv new.txt packages/waffle/kernel/calls/imports.ts
