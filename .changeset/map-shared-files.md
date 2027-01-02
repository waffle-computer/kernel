---
"@waffle-os/runtime": patch
---

Programs with shared memory can map files with `mmap(MAP_SHARED)`. Other processes see what they store there, `read` and `write` see the same bytes, and `msync` brings them to the disk. A file can get longer or shorter while it is mapped. A program prepared with `storeNotes` notes where it writes, so the kernel doesn't have to compare the whole mapping. Atomic instructions, mutexes and semaphores between processes need `storeNotes` too: without it an atomic instruction changes only the process's own copy.

Changes in mapped files are saved together with the other changes, also when the page is closed. When the storage is nearly full, as much is saved as fits, and `msync` and `fsync` report `ENOSPC`.

The page and its local services can read changed rectangles from a mapped file with `readRects`. A local service can also exchange open files and pipes with programs.
