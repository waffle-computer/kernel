---
"@waffle-os/runtime": patch
---

The kernel keeps `truncate` on the same file across renames and cache eviction attempts, even when the open file table is full.
