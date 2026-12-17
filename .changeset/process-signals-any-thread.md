---
"@waffle-os/runtime": patch
---

A caught signal sent to a threaded process now reaches a thread that does not block it. When the main thread blocks it, the first other thread whose mask leaves it unblocked runs the handler, as on Linux, so `kill(getpid(), sig)` no longer waits forever in a program that blocks the signal everywhere but one worker thread. The choice is made again when a mask, a handler or the set of threads changes. `sigtimedwait`, `sigwaitinfo` and `sigwait` now work on any thread: they take a signal sent to the thread or to the process instead of failing with `EINVAL`. A signal sent to the main thread with `pthread_kill`, or raised by it, stays the main thread's.
