---
"@waffle-os/runtime": patch
---

Pin `waffle-computer/wasi-libc` `waffle-v0.4.28`: path-only descriptors (`O_PATH`), `statfs`/`fstatfs`, `sysinfo`, `getrandom`, the `mount` calls, `SIGRTMIN`/`SIGRTMAX` with `sigqueue`, `pthread_kill`, deferred `pthread_cancel`, pseudoterminal locking and `forkpty`, and thread names in `libc.a`. A claimed signal's raw record grows to 28 bytes and carries the sender's uid. The Rust `libc` bindings gain the same declarations, and new C and Rust fixtures compare these calls with native Linux.
