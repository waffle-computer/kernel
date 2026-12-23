---
"@waffle-os/runtime": patch
---

Leave the check of the code that lets a program fork to the browser, which checks it anyway before it runs. The runtime builds that code at the program's first fork. `wafflify.wasm` is smaller and the first fork of a large program is faster. If the browser refuses the code, `fork` fails with `EIO` and `onError` receives an error named `CompanionRefusedError` with the browser's message.
