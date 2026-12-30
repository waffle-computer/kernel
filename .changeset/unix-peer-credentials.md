---
"@waffle-os/runtime": patch
---

In the Rust kernel, `SO_PEERCRED` now reports the process that called `listen`, `connect` or `socketpair`, with the same user and group IDs as `getuid` and `getgid`. The saved identity survives a fork or the other process exiting.
