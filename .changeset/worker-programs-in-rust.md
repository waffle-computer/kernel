---
"@waffle-os/runtime": patch
---

With the Rust core, a Worker skips compiling a program ahead of time if the file changes, the lock is busy or opening it would leave no free file handle. A new read can retry after a previous Worker left a disk error unread. The first start can still compile it. When a program returns, the Worker checks for pending signal handlers in Rust.
