---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, `filesystem.remove()` and a recursive `unlink` of a folder see every mounted volume in the tree, also while a program renames a directory above it. So the caller gets `EBUSY` before the first file goes. A folder that somebody has removed answers `EINVAL` when it is to remove itself.
