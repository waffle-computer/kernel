---
"@waffle-os/runtime": patch
---

Only the browser now checks the code that the runtime builds for a program's first `fork`. The runtime no longer checks it before, so `wafflify.wasm` is smaller and the first fork of a large program is faster. If the browser refuses the code, `fork` fails with `EIO` and `onError` receives an error named `CompanionRefusedError` with the browser's message.
