---
"@waffle-os/runtime": patch
---

The Rust core now reports `ENOTDIR` when a program tries to unlink a descriptor link such as `/proc/self/fd/3/`. A hard link from the store to a free name in a mounted folder reports `ENOENT` for a trailing slash and `EROFS` for a read-only mount.

A relative unlock now succeeds if another thread replaces the descriptor while the host resolves the range.
