---
"@waffle-os/runtime": patch
---

`poll`, `select` and `epoll_wait` now return a descriptor that is already ready when a signal is pending too, as Linux does. Before, `poll`, `select` and an `epoll_wait` that may wait ran the handler and failed with `EINTR`. A zero-timeout `epoll_wait` already returned what was ready, but its handler ran only later. The handler now runs before every one of these calls returns. Programs without a signal dispatcher keep the old order.
