---
"@waffle-os/runtime": patch
---

Pass audio and media sessions to `runtime.spawn` and `startCommand` to let WebAssembly commands use Web Audio and WebCodecs. Descendants inherit the selection. Each program that imports a selected service gets its own grant, shared by its threads.
