---
"@waffle-os/runtime": patch
---

Repairs in how programs wait for events, found while these calls are written once more in Rust:

- `epoll_ctl` takes `EPOLLEXCLUSIVE` only where Linux does, and where several errors are true it gives the one that Linux gives. `write` to an `epoll` descriptor fails with `EINVAL` and not with `EBADF`.
- A watch of a whole tree with `IN_ONESHOT` ends after its first event, also when that event is further down in the tree.
- `sigtimedwait` says that a signal came from a thread of the program when it did. Before, it could say what was true of the signal before it.
- `read` of a `signalfd` says which signals a thread of the program sent, and which process sent them.
- `epoll_pwait` with a timeout of 0 doesn't deliver a signal that only its mask lets in, as on Linux.
- `timerfd_gettime` never tells more time than is left, also when other threads keep the kernel busy.
- When `dup2` replaces a descriptor and its Worker is lost in the middle, no file stays open for ever.
- An `epoll` that watches a socket for errors hears of a reset by the other side, also when that side is watched too.
- A socket that was watched before its `connect` gets a connection of its own. Before, it could share a buffer with a watch of a socket that was gone, and then its `epoll` said nothing about room.
- `epoll_wait` tells of a listener of this computer that was shut down, and of room in a local socket that has shut down its writing.
