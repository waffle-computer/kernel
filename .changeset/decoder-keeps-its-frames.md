---
"@waffle-os/runtime": patch
---

- A video or sound decoder no longer fails with `ENOSPC` when frames arrive while the program still holds others. Every chunk it accepted delivers its frames, and only new chunks are refused with `EAGAIN` until the program releases some.
- A signal that arrives while a program waits to send a codec command no longer ends its connection. `append` returns `EINTR` only while nothing of the command is written.
