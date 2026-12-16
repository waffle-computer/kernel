---
"@waffle-os/runtime": patch
---

Guests can open path-only descriptors, as Linux's `O_PATH` does: `runtime_fs.path_open_mode` takes the `O_PATH` oflag (128), and spawn file actions open path-only for libc's `O_PATH`, `O_SEARCH` and `O_EXEC`. The descriptor names an inode without opening it, so a FIFO does not wait, `/dev/ptmx` allocates no terminal and a mode-`0000` file opens. It answers `fstat`, `fchdir`, `readlinkat(fd, "")` and use as a `*at` directory, and every other descriptor call fails `EBADF`. It survives `dup`, fork, exec (subject to close-on-exec), threads and spawn.
