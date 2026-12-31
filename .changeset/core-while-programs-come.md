---
"@waffle-os/runtime": patch
---

A page asks for the kernel's Wasm file as soon as it starts, and gets it ready while its programs load. It counts the kernel's memory before it takes it, and a start that fails gives it back.
