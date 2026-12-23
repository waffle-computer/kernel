---
"@waffle-os/runtime": patch
---

Leave the check of a forking program's rewind code to the browser. `wafflify.wasm` is smaller and the first fork of a large program is faster. If the browser refuses the code, `fork` fails with `EIO` and `onError` receives a `CompanionRefusedError` with the browser's message.
