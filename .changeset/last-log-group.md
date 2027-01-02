---
"@waffle-os/runtime": patch
---

A saved workspace that had used up the numbers of its log said that later changes were saved, and lost them at the next start. Now `sync()` and `fsync` fail with `ENOSPC` when there is something to save. The system still starts, and everything saved before is there. It takes about two thousand million saves, or about 2,000 starts after which saved changes were missing.
