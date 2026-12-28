---
"@waffle-os/runtime": patch
---

The Rust kernel keeps `truncate` on the same file across renames and cache eviction attempts, even when the open file table is full.
