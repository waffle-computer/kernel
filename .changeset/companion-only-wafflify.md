---
"@waffle-os/runtime": patch
---

Pages download a smaller `wafflify.wasm` on the first fork of a prepared program. It now holds only the code that builds the rewind companion. `loadWafflifyPreparation()` loads the new `wafflify-prepare.wasm`, which pages never request.
