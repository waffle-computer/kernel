---
"@waffle-os/runtime": patch
---

Repairs in how programs wait for events, found while these calls are written once more in Rust:

- `epoll_ctl` takes `EPOLLEXCLUSIVE` only where Linux does, and where several errors are true it gives the one that Linux gives. `write` to an `epoll` descriptor fails with `EINVAL` and not with `EBADF`.
- A watch of a whole tree with `IN_ONESHOT` ends after its first event, also when that event is further down in the tree.
- `sigtimedwait` says that a signal came from a thread of the program when it did. Before, it could say what was true of the signal before it.
- When `dup2` replaces a descriptor and its Worker is lost in the middle, no file stays open for ever.
