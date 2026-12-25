---
"@waffle-os/runtime": patch
---

`dispose()` of a runtime without storage no longer says that files were not saved when a Worker keeps the kernel's lock during the last step. Its files are only in memory, so there was nothing to save.
