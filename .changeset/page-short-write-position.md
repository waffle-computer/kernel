---
"@waffle-os/runtime": patch
---

With the Rust core, a page writing a file in several steps no longer leaves gaps when the disk cache can fit only part of a write.
