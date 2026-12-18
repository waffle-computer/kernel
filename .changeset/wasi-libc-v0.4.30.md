---
"@waffle-os/runtime": patch
---

Pin `waffle-computer/wasi-libc` `waffle-v0.4.30`: `sem_open`, `sem_close` and `sem_unlink` give named semaphores between processes, a signal handler ends `sem_wait` and `sem_timedwait` with `EINTR` as on Linux, and `pipe2` takes `O_NONBLOCK`. `sysconf` reports `_SC_SEM_NSEMS_MAX` and `_SC_SEM_VALUE_MAX`, and `acosf` and `atanf` round their end points to the nearest float. A program that installs signal handlers must check the result of `sem_wait`, as on Linux.
