---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, a write to an open file whose directory was deleted no longer tells whoever watches the tree above that events were lost.
