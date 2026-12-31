---
"@waffle-os/runtime": patch
---

`runtime.sharedMemory.snapshot()` and `runtime.sharedMemory.check()` work on the new kernel. The snapshot has all shared memory of the page, also that of an ended runtime whose Workers aren't gone yet. `check()` estimates what the kernel would reserve for a program with threads. That can be more or less than the program declares.
