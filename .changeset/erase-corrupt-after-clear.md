---
"@waffle-os/runtime": patch
---

`workspaces.eraseCorrupt(name)` no longer deletes a new, healthy volume of the same name when the site's data is cleared, and another tab makes that volume, while it is still erasing the damaged one. It now fails with `OWNER_LOST`, which means that the page needs a reload.
