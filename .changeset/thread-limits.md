---
"@waffle-os/runtime": patch
---

A process can run 32 secondary threads, up from 4, and a page 64 thread images, up from 8; the 33rd `pthread_create` in a process and any spawn past the page cap answer `EAGAIN`. `sysconf(_SC_NPROCESSORS_ONLN)`, `/proc/cpuinfo` and `/proc/stat` report `navigator.hardwareConcurrency` up to 16 processors. The filesystem kernel admits one RPC lane per thread image beside its 30 process-image lanes, and each process directory row holds 32 thread ids.
