---
"@waffle-os/runtime": patch
---

The SDK command runner can run shared-memory WebAssembly programs with threads under Node and Bun on Linux. Pass one `--dir GUEST=HOST` covering the executable and its files. Build tools can read inputs and write generated files directly in that directory.

Pass a function that returns a readable stream as a command's `stdin` to open it on the first read or check for readable data. The SDK uses this to leave the caller's input untouched when a build tool never asks for it.
