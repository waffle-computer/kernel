---
"@waffle-os/runtime": patch
---

A thread that sleeps in `fd_read` or `fd_write` on a pipe keeps the pipe open when another thread replaces the descriptor, for example with `dup2`. The read or write could end early or fail before, and the other side of the pipe could get `EPIPE`. A read or write of a pipe that was replaced just before it started no longer fails with `EBADF`.

An interrupted `epoll_pwait` whose epoll another thread closed now returns `EINTR`, as on Linux, not `EBADF`.
