---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, programs with shared memory can map files with `mmap(MAP_SHARED)`. Other processes see what they store there, `read` and `write` see the same bytes, and `msync` brings them to the disk. A file can get longer or shorter while it is mapped. The program has to be prepared with `storeNotes`.

The page and its local services can read changed rectangles from a mapped file with `readRects`. A local service can also exchange open files and pipes with programs.
