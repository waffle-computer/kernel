---
"@waffle-os/runtime": patch
---

A call already waiting for I/O keeps waiting when another process sets `O_NONBLOCK` and an unrelated event wakes the caller. Programs can also use `fchmod` and `futimens` on an open named pipe, even after its name has been removed.
