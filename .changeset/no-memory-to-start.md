---
"@waffle-os/runtime": patch
---

Without memory for another program, `execve`, `posix_spawn` and `fork` answer `ENOMEM`, and the program that asked goes on. It ended with signal 9, and so did a program that had forked while its child waited. A program that the browser can't link is refused with `ENOEXEC` in the same way.
