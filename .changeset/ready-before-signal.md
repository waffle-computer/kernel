---
"@waffle-os/runtime": patch
---

`poll`, `select` and `epoll_wait` now return a descriptor that is already ready when a signal is pending too, as Linux does. Before, the call ran the handler and failed with `EINTR`, which secondary threads hit most often. The handler still runs before the call returns. Programs without a signal dispatcher keep the old order.
