---
"@waffle-os/runtime": patch
---

If the server sends a `kernel-lanes.wasm` that doesn't fit the kernel, a program with an adapter fails with a `RuntimeFileError` that names the file and the cause. The next one asks the server again.
