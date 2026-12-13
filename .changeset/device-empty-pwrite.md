---
"@waffle-os/runtime": patch
---

A zero-byte `pwrite` to `/dev/full` now fails with `ENOSPC`, as it does on Linux. The call leaves the shared file offset unchanged.
