---
"@waffle-os/runtime": patch
---

Share immutable copy-on-write pending-block snapshots across concurrent diskfs revision pins instead of cloning the full pending-block map on every read, and skip pending-block pinning and B+tree allocation for inline-only files.
