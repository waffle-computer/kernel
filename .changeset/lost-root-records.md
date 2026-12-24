---
"@waffle-os/runtime": patch
---

A volume that has been in use and has lost both its root records now fails to open with `CORRUPT_DISK`, and its file stays as it is. Before, it opened empty and new files went over the old ones.
