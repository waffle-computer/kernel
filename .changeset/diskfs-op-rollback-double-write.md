---
"@waffle-os/runtime": patch
---

Fix `DiskfsDriver.withOpRollback` leaving stale entries in `pendingBlocks` when an op allocates a block and rewrites it in place (directly or across nested rollback scopes) before rolling back.
