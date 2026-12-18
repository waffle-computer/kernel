---
"@waffle-os/runtime": patch
---

A wait with the longest timeout no longer reports a timeout at once in Chromium. A bug in V8 ends `Atomics.wait` immediately when its timeout is exactly 2^63 nanoseconds, and the kernel passed it that value for `memory.atomic.wait32`, `memory.atomic.wait64` and the memory group futex waits. libc uses the longest timeout for any deadline more than 292 years away, so `sem_timedwait` and the other timed pthread waits could fail with `ETIMEDOUT`.
