---
"@waffle-os/runtime": patch
"@waffle-os/relay": patch
---

Move lazy continuation rewind copies out of `main.wasm` into on-demand companion modules synthesized from `main`'s normal bodies and its `wafflify.rewind_map` custom section, advancing continuation ABI to revision 2, `wafflify` revision to 7, and `waffleHostInterface` to 10.
