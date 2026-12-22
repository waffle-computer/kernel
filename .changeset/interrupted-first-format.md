---
"@waffle-os/runtime": patch
---

A site whose first start was cut short opens again. When storage was full or the tab died while a named root was first set up, a partly written superblock made every later start fail with `CORRUPT_DISK` until `workspaces.eraseCorrupt()` or a clear of the site's data. The next start now formats such a volume again. A volume that ever finished its format is still never formatted again, and one whose superblocks were both zeroed now fails with `CORRUPT_DISK` instead of being replaced with an empty one.
