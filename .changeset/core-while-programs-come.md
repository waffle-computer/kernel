---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, a page asks for the core as soon as it starts, and gets it ready while its programs load. It counts the core's memory before it takes it, and a start that fails gives it back. Pages still run the core in TypeScript, and for them the start does the same as before.
