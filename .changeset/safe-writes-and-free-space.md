---
"@waffle-os/runtime": patch
---

When a program opens a file with `O_SYNC` or `O_DSYNC`, each write to it now returns once the bytes are saved, and fails when they could not be. Before, the flags did nothing. `statfs` and `statvfs` now say how much room the volume has, instead of the same numbers each time, and `fstatfs` and `fstatvfs` work for open files.
