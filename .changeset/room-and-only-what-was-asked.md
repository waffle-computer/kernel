---
"@waffle-os/runtime": patch
---

Whoever waits for room in a full pipe or local stream socket of 4 KiB is woken as soon as it can grow because memory became free elsewhere. Before, a `write`, `poll` or `epoll_wait` could sleep for ever when many pipes and programs had used up the kernel's blocks.
