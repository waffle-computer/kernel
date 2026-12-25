---
"@waffle-os/runtime": patch
---

A start no longer succeeds when the site's data was cleared just before it was over. `filesystem.ready()` then resolved, although the workspace was already gone, and the first call about files failed. It now rejects with `OWNER_LOST`, after `onOwnershipLost` has run with `"storage-lost"`.
