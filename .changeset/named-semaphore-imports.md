---
"@waffle-os/runtime": patch
---

Add named semaphores to the filesystem kernel: `runtime_fs.sem_attach`, `sem_detach`, `sem_wait`, `sem_post` and `sem_getvalue`. Processes that open the same tmpfs file share its count, waits follow Linux's rules for deadlines, signals and `SA_RESTART`, and `fork` keeps the open semaphores. libc's `sem_open` does not use them yet.

The interrupt rewriter revision is now 56, so prepared programs must be prepared again.
