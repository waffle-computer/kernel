---
"@waffle-os/runtime": patch
---

Add kernel `epoll` (`runtime_proc.epoll_create1`, `epoll_ctl`, `epoll_pwait`) and end-to-end `POLLRDHUP`/`EPOLLRDHUP` support across sockets, pipes, FIFOs, TTYs, `eventfd`, `timerfd`, `signalfd`, and nested `epoll` instances, backed by a lazy 96 KiB page-allocated `SocketEpollSlab` between `waffle-net` and `waffle-fs`.
