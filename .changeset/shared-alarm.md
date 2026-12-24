---
"@waffle-os/runtime": patch
---

An alarm from `alarm` or `setitimer` now belongs to the whole process, as on Linux. Every thread can read and stop it, and it still rings after the thread that set it has ended or another thread has started the next program with `exec`. Until now each thread had an alarm of its own, which was lost with it.

A program that runs behind a lane also hears its alarm while it waits, and no longer only when the wait is over.
