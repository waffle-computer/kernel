---
"@waffle-os/runtime": patch
---

Files that programs open with `O_SYNC` or `O_DSYNC` are now really saved when a write to them returns, and the write fails when they could not be saved. Before, it returned at once. `statfs`, `statvfs` and tools like `df` now say how much room the volume has, instead of the same numbers each time, and `fstatfs` and `fstatvfs` work for open files.
