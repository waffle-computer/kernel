# Where a build server or the PC has what the lab does not build itself. Source it.
export PATH=$HOME/.local/share/mise/shims:$PATH
late_cache=/work/cache/waffle-redesign
# All test programs in one place, the joined prototype's and `late.wasm`.
cp -pu "$late_cache"/joined-guests/*.wasm "$late_cache/late/guests/"
export LAB_GUESTS=$late_cache/late/guests
if [[ -d $late_cache/tools ]]; then
  export LAB_WAFFLIFY=$late_cache/tools/wafflify.wasm LAB_PLAYWRIGHT=$late_cache/tools/playwright-core/index.mjs
else
  export LAB_WAFFLIFY=$late_cache/late/tools/wafflify.wasm
fi
