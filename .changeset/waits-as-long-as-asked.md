---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust:

- `poll`, `epoll_wait`, `sigtimedwait` and waits on a futex no longer end a little before their time, and a limit below a microsecond is no longer taken for none.
- `sigsuspend`, `ppoll` and `epoll_pwait` don't begin to wait when a signal handler has just canceled the thread. A program in a Worker of its own slept for good there.
- A read of a saved file that isn't in memory yet brings one whole file, also when another thread puts a different one at the same descriptor.
- Opening a device that has no driver fails with `ENXIO`, as on Linux.
