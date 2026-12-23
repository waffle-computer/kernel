# call-costs.sh ENGINE: the calls of this checkout beside those of the commit before. Runs on a build server.
export LAB_PLAYWRIGHT=/work/cache/waffle-redesign/tools/playwright-core/index.mjs
mkdir -p before && git archive ${2:-caff1d5c7505dc28ee52afd7486387527efed5d3} lab packages/waffle | tar -x -C before
cp lab/isolation/call-costs-side.ts before/lab/isolation/
LAB_BEFORE=$PWD/before timeout 500 bun lab/isolation/call-costs.ts $1 10
echo "costs $1 $?"
