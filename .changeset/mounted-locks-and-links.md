---
"@waffle-os/runtime": patch
---

The Rust core keeps a relative lock on the same mounted file when another thread replaces the descriptor. A hard link to an occupied name in a mounted folder now reports `EEXIST`.

When a Worker ends, edge-triggered `epoll` no longer repeats the event of a terminal in which nothing changed. If that Worker had the kernel's lock, one repeat is still possible. CPU times in `/proc` now count every whole tick.
