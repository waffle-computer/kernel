---
"@waffle-os/runtime": patch
---

The tooling command runner, which runs one program outside Waffle, no longer drops a stop. `raise(SIGSTOP)`, an unblocked `SIGTSTP` and the other ways to stop the program now fail with `ENOTSUP`, because nothing there could continue it. They used to report success and do nothing.
