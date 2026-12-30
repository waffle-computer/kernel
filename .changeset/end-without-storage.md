---
"@waffle-os/runtime": patch
---

`dispose()` of a runtime without storage no longer says that files were not saved, and no longer takes a second, when it comes in the moment in which the Worker for large files starts. The page ended that Worker while it could have the kernel's lock, and then waited for the lock in vain. Without storage all files are only in memory, so there was nothing to save.
