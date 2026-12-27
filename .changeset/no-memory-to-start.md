---
"@waffle-os/runtime": patch
---

When there is no memory for another program, `execve` and `posix_spawn` answer `ENOMEM`, and the program that asked goes on. Before, the new program ended with signal 9. `fork` answers the same when the browser has no memory for a copy. A program that has forked and needs memory of its own waits up to three seconds for some before it ends, and so does one that has moved to another Worker. A program that the browser can't link is refused with `ENOEXEC`.
