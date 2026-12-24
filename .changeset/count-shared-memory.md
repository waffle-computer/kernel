---
"@waffle-os/runtime": patch
---

`runtime.sharedMemory.snapshot()` and `runtime.sharedMemory.check()` work on the new kernel. The snapshot has all shared memory of the page, also that of an ended runtime whose Workers aren't gone yet. `check()` counts what the kernel makes for a program with threads, 256 MiB, and not what the program declares.
