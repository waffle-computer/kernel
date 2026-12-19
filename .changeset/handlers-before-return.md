---
"@waffle-os/runtime": patch
---

The kernel now checks for pending signal handlers as system calls such as `stat` and `open` return, on both the main thread and workers. This lets a shell notice Ctrl-C while looking up a command. Completed calls keep their results. Signals arriving after the check may wait for the next delivery point.

Rebuild guests that install handlers with Waffle libc 0.4.32. It retries deferred delivery after the outermost unlock so a handler can call `close` without waiting on its own thread's lock.
