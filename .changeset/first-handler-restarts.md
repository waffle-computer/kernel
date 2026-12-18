---
"@waffle-os/runtime": patch
---

A blocking call interrupted by several handled signals now restarts when the first handler that ran has `SA_RESTART`, as on Linux, where only the first signal taken meets the call. Before, every handler had to have it. libc's new `NO_RESTART` dispatch bit still ends the call with `EINTR` when a `pthread_cancel` request can act there, even if it arrived during a later handler.
