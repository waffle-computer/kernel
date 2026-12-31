---
"@waffle-os/runtime": patch
---

If the server sends a `kernel-lanes.wasm` that doesn't fit the kernel, a program with an adapter now fails with a `RuntimeFileError` that names the file and the cause, and the next one asks the server again. The test filesystem also names a kernel that wants other imports, and reads the file again the next time.
