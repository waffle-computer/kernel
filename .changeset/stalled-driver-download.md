---
"@waffle-os/runtime": patch
---

A `wafflify.wasm` download that stalls now fails after 45 seconds. `onError` receives a `RuntimeFileError` with the reason `unreachable`, the first `fork` fails with `EIO`, and the next `fork` downloads the file again. Before, `fork` failed with `EAGAIN` after a minute and the page heard nothing.
