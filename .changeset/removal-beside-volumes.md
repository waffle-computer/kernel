---
"@waffle-os/runtime": patch
---

`filesystem.remove()` empties a directory only when no volume is mounted in it, also while a program renames a directory above it. Such a program could make the page empty a tree with a volume in it. The caller heard `EBUSY`, and files were gone. With the kernel's core in Rust the same is true of a recursive `unlink` of a folder, and a folder that somebody has removed answers `EINVAL` when it is to remove itself. A recursive `unlink` of a folder ends with `ENOTEMPTY` when a program keeps adding names, where it went on for as long as they came.
