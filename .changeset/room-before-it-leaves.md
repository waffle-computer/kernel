---
"@waffle-os/runtime": patch
---

`posix_spawn` and `exec` no longer report success for a program that then gets no memory. This happened when another Worker started it, mostly in the background: the child ended by signal 9 after three seconds and had never run. Now the program comes back and begins in memory that its first Worker has kept. If nothing is kept there either, the call fails with `ENOMEM`. Four kinds can still end by `SIGKILL` when the browser refuses their memory after `exec`: a program with shared memory, one that a program with an adapter starts, a program from a file outside the system image that a program with threads starts, and a forked child whose program isn't compiled yet, when nothing is kept for it.
