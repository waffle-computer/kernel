---
"@waffle-os/runtime": patch
---

A `wafflify.wasm` download that takes longer than 45 seconds, for example because the server stops sending, now fails. `onError` receives a `RuntimeFileError` with the reason `unreachable`, every `fork` that waited fails with `EIO`, and the next `fork` downloads the file again. Before, `fork` failed with `EAGAIN` after a minute and the page heard nothing.
