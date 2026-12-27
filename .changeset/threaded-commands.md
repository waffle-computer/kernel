---
"@waffle-os/runtime": patch
---

The SDK command runner can run shared-memory WebAssembly programs with threads under Node and Bun on Linux. Pass one `--dir GUEST=HOST` covering the executable and its files. Build tools can read inputs and write generated files directly in that directory.
