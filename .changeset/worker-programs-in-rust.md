---
"@waffle-os/runtime": patch
---

With the Rust core, a Worker skips compiling a program ahead of time if the file changes, the lock is busy or no file handle is free. The first start can still compile it. When a program returns, the Worker checks for pending signal handlers in Rust.
