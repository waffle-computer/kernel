---
"@waffle-os/runtime": patch
---

A wrong `wafflify.wasm` that runs out of stack as it starts is now reported to `onError` and downloaded again. In Chromium and Safari it stayed in use, and every `fork` failed with `ENOMEM`.
