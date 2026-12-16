---
"@waffle-os/runtime": patch
---

Add `runtime_proc.thread_exit`, which libc calls before it wakes `pthread_join`. An announced thread stops counting against its process's 32-thread limit at once, so a program that joins every thread at its limit can start as many again. The announcement also ends the thread's signal life: signals still pending on it are dropped and no handler runs on it afterwards. A spawn past a limit fails with `EAGAIN` at once. A spawn that finds no room for its image, under the page's 64-image limit or in the memory ledger, waits at most 5 seconds in total while an exiting image's Worker stops, and fails at once when none is stopping.
