---
"@waffle-os/runtime": patch
---

With the Rust core, the disk Worker now links its WebAssembly module while programs download. The page prepares its own instance while the Worker opens the saved volume. Memory-only starts keep their previous order.
