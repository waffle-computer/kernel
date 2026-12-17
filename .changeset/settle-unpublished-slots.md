---
"@waffle-os/runtime": patch
---

Opening or creating a file beneath a directory descriptor no longer fails with `EBADF` because another thread was replacing that descriptor. A thread that read a descriptor slot while the filesystem Worker was partway through updating it took the slot for a closed one; it now asks the Worker. The same read could refuse a new socket or drop a descriptor from a fork child.
