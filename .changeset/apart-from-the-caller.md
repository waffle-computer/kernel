---
"@waffle-os/runtime": patch
---

`stageProgram` takes `oneCallerInlineMaxNodes`, a lower limit for the functions that `wasm-opt` inlines into their only caller. When Wafflify refuses a function that is too large, the error now has its name, its size, the limit and this option.
