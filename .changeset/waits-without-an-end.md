---
"@waffle-os/runtime": patch
---

`epoll_wait` without a time limit now hears of a timer that another thread or process adds to the epoll, or asks for again, while it waits. Before, it slept on when the timer came due, unless something else happened. `waitid` and `waitpid` now fail with `ECHILD` when the only child turns out to be one that `posix_spawn` could not start, instead of waiting for ever.
