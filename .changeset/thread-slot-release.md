---
"@waffle-os/runtime": patch
---

A program that joins every thread at its thread limit can start as many again at once. A thread now stops counting against its process's 32-thread limit when the kernel retires it, right after it returns, instead of when its Worker has stopped. A spawn at the process limit waits up to 2 seconds for a thread to retire, since libc wakes `pthread_join` before the exit reaches the kernel, and a spawn at the page's 64-image limit waits for a stopping image. Pools that join their workers and start a new pool, such as zstd's and TBB's, no longer fail with `EAGAIN`.
