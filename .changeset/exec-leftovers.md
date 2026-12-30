---
"@waffle-os/runtime": patch
---

A program with threads that calls `exec` no longer hangs when the page loses the Worker of a thread that was just forking. With the kernel's core in Rust, a program also begins without the `SIGCHLD` flags of the one before it, a parent that ignores `SIGCHLD` doesn't find it waiting, closing a Unix socket with `SO_LINGER` and no time is not a reset, and `inotify_add_watch` keeps to the directory where the call began, all as on Linux.
