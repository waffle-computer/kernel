---
"@waffle-os/runtime": patch
---

A signal handler that is due now runs before a system call returns to the program, as on Linux. Before, `stat`, `open`, `close`, `getpid` and most other calls returned first, and the handler ran a little later. A program that made such a call and then checked whether its handler had run could miss the signal: pressing Ctrl-C in bash while it looked up a command sometimes left the shell without a new prompt. Calls keep their results, and none of them fails with `EINTR` because of this.
