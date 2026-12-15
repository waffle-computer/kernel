---
"@waffle-os/runtime": patch
---

Add PID 1 boot primitives (`runtime.boot`), race-free POSIX orphan reparenting with live `getppid()`, logical PID 1 signal protection and boot-mode `kill(-1, sig)`, `/dev/console` and guest-owned boot PTYs with finite `closeAndDrain()`, `runtime_fs.sync`, `runtime_proc.reboot`, and pin `waffle-v0.4.26`.
