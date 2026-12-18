---
"@waffle-os/runtime": patch
---

Read a pipe across writes until the buffer is full or the pipe is empty, as on Linux. A read used to return one write's bytes at most. A program that takes a partial read beside a hangup for the end of the pipe could lose the rest. An `EPOLLET` watch now also reports bytes the relay delivers after a read returned `EAGAIN`.
