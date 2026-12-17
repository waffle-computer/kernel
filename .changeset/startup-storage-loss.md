---
"@waffle-os/runtime": patch
---

Storage lost while a runtime starts, for example because the site's data was cleared as the workspace opened, is now reported like a loss after startup. `filesystem.ownershipLost` is `true` and `filesystem.onOwnershipLost` has run once with reason `"storage-lost"` before `ready()` rejects with the same error. Before, `ready()` rejected and nothing recorded the loss or its reason. Startups that fail for another reason still report no loss. `onOwnershipLost` also no longer runs for a kernel report that arrives after disposal finished.
