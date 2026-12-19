---
"@waffle-os/runtime": patch
---

A program killed by a signal, or ended by another of its threads, no longer sees an error from a call that failed because it had already ended. Such a call could return `EIO`, and a program that ignored it ran on until its next checkpoint. The call now never returns, as on Linux.
