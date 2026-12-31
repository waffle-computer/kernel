---
"@waffle-os/runtime": patch
---

The page goes on by itself after a call of its own was cut off, for example by a full stack, and the clean-up after it too.

A read from the disk no longer waits for good when memory is full and the Worker of the thread before it is lost just before it wakes the disk Worker.

A program that is stopped with `SIGSTOP` in the middle of a read no longer keeps other programs from reading on a full disk.
