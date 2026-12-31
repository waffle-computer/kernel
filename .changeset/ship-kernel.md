---
"@waffle-os/runtime": patch
---

If you build the runtime's files into a folder for `createRuntime({ files })`, copy `kernel/core/kernel.wasm` and `kernel/core/kernel-lanes.wasm` from the package into it too. With `waffle()`, Vite adds both by itself.
