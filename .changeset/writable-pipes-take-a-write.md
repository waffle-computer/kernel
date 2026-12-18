---
"@waffle-os/runtime": patch
---

A pipe is now reported writable only while a write of `PIPE_BUF` (4096) bytes goes in whole, as on Linux. Before, `poll` and `epoll` reported it writable with any byte free, while a nonblocking write of 4096 bytes or fewer still failed with `EAGAIN`. Programs that polled again spun, and `runtime.run` with byte `stdin` could hang for good, with its timers and `deadlineMs` stopped. An `EPOLLET` watch of a write end now reports once when a full pipe gets room, not after every read.
