---
"@waffle-os/runtime": patch
---

A disk that fails to read for a moment no longer makes a healthy volume look damaged in Firefox, where a failed read throws no error. The read now fails with `EIO` instead of `CORRUPT_DISK`, so `workspaces.eraseCorrupt(name)` keeps the volume instead of deleting it. A small file, and files stored next to it, no longer stay unreadable after one failed read until the volume is opened again.
