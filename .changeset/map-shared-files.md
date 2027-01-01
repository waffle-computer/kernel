---
"@waffle-os/runtime": patch
---

Programs with shared memory can map files with `mmap(MAP_SHARED)`. Other processes see what they store there, `read` and `write` see the same bytes, and `msync` brings them to the disk. A file can get longer or shorter while it is mapped. A program prepared with `storeNotes` notes where it writes, so the kernel doesn't have to compare the whole mapping.

The page and its local services can read changed rectangles from a mapped file with `readRects`. A local service can also exchange open files and pipes with programs.
