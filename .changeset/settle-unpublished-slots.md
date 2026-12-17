---
"@waffle-os/runtime": patch
---

A descriptor no longer fails with `EBADF` in one thread because another thread replaced it at the same moment. A thread that read a descriptor slot while the filesystem Worker was partway through updating it took the slot for a closed one; it now asks the Worker. The same read could refuse a new socket or drop a descriptor from a fork child.
