---
"@waffle-os/runtime": patch
---

A program that runs out of stack now ends by `SIGSEGV` (status 139), as it does on Linux. Before, it exited with status 1 and printed the browser's own `RangeError`, and a stack that ran out inside a system call could come back to the program as `EIO` or `ENOMEM`.
