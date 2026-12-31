---
"@waffle-os/runtime": patch
---

The page goes on by itself after a call of its own was cut off, for example by a full stack, and the clean-up after it too. Before, it kept the lock of the kernel's tables until it started or ended a program. Meanwhile its calls about files, pipes and sockets failed, and a Worker that was lost was never buried, so its programs stayed.

A read from the disk no longer waits for good when memory is full and the Worker of the thread before it is lost just before it wakes the disk Worker.

A program that is stopped with `SIGSTOP` in the middle of a read no longer keeps its page in memory until it goes on. On a full disk, other programs waited for that with their own reads.
