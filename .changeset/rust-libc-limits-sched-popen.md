---
"@waffle-os/runtime": patch
---

Declare the resource limit calls and `RLIMIT_*` constants, the `sched_*` and `pthread_*` scheduling calls, `memalign`, and `popen`/`pclose` with the calls that use their stream, in the Rust `libc` crate for Waffle.
