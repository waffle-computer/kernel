---
"@waffle-os/runtime": patch
---

A caught signal that the main thread raises just before another thread calls `exec` no longer reaches the new program. The new program has no handler for it, so the signal could kill it. The main thread of a program that has started a thread now sends its own `raise` and `SIGPIPE` signals through the process owner, which adds about 0.2 ms to such a `raise`. Programs without threads are unchanged. The `SIGPIPE` of its own write reports `SI_USER` and the process ID, as on Linux.
