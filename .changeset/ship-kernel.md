---
"@waffle-os/runtime": patch
---

Waffle now starts with the Rust kernel. If you use `createRuntime({ files })`, copy `kernel/core/kernel.wasm` and `kernel/core/kernel-lanes.wasm` from the runtime package into that folder alongside the Workers. Vite includes both modules automatically.
