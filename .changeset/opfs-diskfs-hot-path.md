---
"@waffle-os/runtime": patch
---

Optimize `vfs/diskfs/` hot paths based on OPFS profiling: co-locate data-block CRC verification inside immutable `dataCache` entries, resolve cached `CowBTree` pages synchronously in single-traversal loops, add `scanPrefixBorrowed()` for directory and internal prefix scans, reuse the encoded root-record CRC in `commit-root.ts`, and replace per-operation allocator snapshotting with nested savepoints and O(1) `freeBlockCount`.
