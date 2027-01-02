---
"@waffle-os/runtime": patch
---

After a restart, `fillPending` could stop at a private directory while looking for a file elsewhere. It now skips subdirectories the caller cannot read and continues the search.
