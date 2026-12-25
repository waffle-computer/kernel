---
"@waffle-os/runtime": patch
---

A page can have a port to each program that brings JavaScript of its own. `registerAdapter(name, module, { connect })` calls `connect({ pid, parentPid, port, ended, kill })` before the first instruction of each program that starts with the adapter, and the adapter finds the other end as `lane.port`. `ended` is aborted when nothing of the program runs any more, so nobody writes to memory that it shares after that, and `kill()` ends the program at once. When `connect` throws, the start fails with `ENOEXEC`, and `onError` says why.
