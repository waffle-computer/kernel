---
"@waffle-os/runtime": patch
---

- Whoever waits for room in a full pipe or local stream socket of 4 KiB is woken as soon as it can grow because memory became free elsewhere. Before, a `write`, `poll` or `epoll_wait` could sleep for ever when many pipes and programs had used up the kernel's blocks.
- An edge-triggered epoll around another one no longer gets an event for a change that the inner watch didn't ask for, such as a timer that is watched with an empty mask.
- An edge-triggered epoll around a level-triggered one gets an event each time that a full pipe or local stream socket has room again. Before, it missed those after the first when nobody looked in between.
- An `EPOLLET` watch for room no longer gets an event when a pipe or local stream socket that had room all along gets more memory, or when a small message goes through it.
- `waitid(P_PGID, 0)` and `waitpid(0)` wait for the group that the caller was in when it called, also when another thread moves the process to another group meanwhile.
