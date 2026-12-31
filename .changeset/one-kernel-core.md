---
"@waffle-os/runtime": patch
---

The package has one kernel core, the one in Rust. The core in TypeScript is gone, and with it the way back to it: a call that the Rust core can't make now fails with `EIO`. Pages still need `kernel/core/kernel.wasm` and `kernel/core/kernel-lanes.wasm`.
