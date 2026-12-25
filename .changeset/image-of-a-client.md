---
"@waffle-os/runtime": patch
---

A listener of `network().listenLocal()` hears again which program of a process has connected: `accepted` has `generation`, which is 1 for the first program of a process and one more after each `exec`. For process 1 it is the `initImageGeneration` of boot. It belongs to the moment of the `connect`, and a child of `fork` has none until it calls `exec`.

Opening `/dev/pts/N` after its master was closed says `ENOENT`, as on Linux, and no longer `EIO`.
