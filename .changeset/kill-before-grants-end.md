---
"@waffle-os/runtime": patch
---

A command that is stopped with `kill()`, `signal(9)` or `deadlineMs` no longer loses its media, audio and graphics sessions or its stdin before the kill. A program that noticed the loss could exit by itself first, and the result then said `exited` instead of `signaled`. A terminal command that is stopped while it is still starting no longer gets its buffered stdin. A command that ends before it reads its stdin stream now cancels that stream, and the stream stays locked.
