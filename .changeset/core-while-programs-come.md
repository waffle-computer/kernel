---
"@waffle-os/runtime": patch
---

A page asks for the Rust kernel as soon as it starts, and gets it ready while its programs load. It counts the kernel's memory before it takes it, and a start that fails gives it back.
