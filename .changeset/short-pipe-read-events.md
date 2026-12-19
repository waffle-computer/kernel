---
"@waffle-os/runtime": patch
---

A program that waits for a pipe or FIFO with `EPOLLET` and stops reading at a short read no longer hangs with bytes left in the pipe. `epoll(7)` allows this, and tokio reads that way. On Linux a short read means the pipe is empty, but here a read could also return less than the pipe held: after a second process had the read end, after a FIFO's read end was opened again, while another thread read the same end, or when it asked for more than 64 KiB. Such a read now gives the watch another event.

A watch also no longer misses an event when almost exactly 4 GiB went through a pipe since its last one.

The pipe layout version goes from 8 to 9, so the host and every prebundled worker must use the same `@waffle-os/runtime` version.
