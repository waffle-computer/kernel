---
"@waffle-os/runtime": patch
---

A blocking write larger than the free space now writes every byte, as on Linux. Before, `fd_write`, `sock_send` and `runtime_net` sends on pipes, FIFOs, terminals and sockets returned as soon as some bytes fit, so a program that did not check the count lost the rest. Such a write returns a smaller count only when a signal handler ran, the thread was canceled, a timeout or an error ended it, or the last reader left, after some bytes were written. `sendmsg` with descriptors sends more than 64 KiB in one call.

When the last reader of a pipe leaves after part of a write, the write returns the count and `SIGPIPE` is raised, as on Linux.

When a signal handler with `SA_RESTART` replaces the descriptor of a blocked read or write, the call goes on with the new descriptor, as on Linux, also for a pipe end received over a Unix socket. That failed with `EBADF`.
