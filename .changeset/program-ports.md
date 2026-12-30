---
"@waffle-os/runtime": patch
---

A page can have a port to each program that brings JavaScript of its own. `registerAdapter(name, module, { connect })` calls `connect({ pid, parentPid, process, parent, port, ended, kill })` before the first instruction of each program that starts with the adapter, and the adapter finds the other end as `lane.port`. `process` and `parent` stand for the process and its parent, also through `exec`, while a number can come again. `ended` is aborted when nothing of the program runs any more, so the program itself writes to no shared memory after that. In WebKit it may never come. `kill()` ends the process whatever it runs by then, and closes the port. On process number 1 it ends the whole system. `runtime.dispose()` closes the ports of all programs that haven't ended. When `connect` throws, the start fails with `ENOEXEC`, and `onError` says why.
