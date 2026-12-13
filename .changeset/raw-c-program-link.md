---
"@waffle-os/runtime": patch
---

The shared C link flags now prevent Clang from running an extra copy of `wasm-opt` from `PATH` before Waffle verifies the linked program. The explicit optimization step still uses the pinned binary.
