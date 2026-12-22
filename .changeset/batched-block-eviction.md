---
"@waffle-os/runtime": patch
---

Evict cached file blocks 64 at a time. Installing programs and writing many files no longer searches the block cache for its oldest entry on every block.
