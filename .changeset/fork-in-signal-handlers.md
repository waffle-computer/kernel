---
"@waffle-os/runtime": patch
---

A signal handler can call `fork()` and `vfork()`. Until now the call returned -1, and the program then ended with a trap or hung. The child goes on in the handler and can call `exec` or `_exit` there. It can't return from the handler or jump out of it, because the code that the signal interrupted goes on only in the parent. A child that does is ended with `SIGKILL`, and the page's console says why.
