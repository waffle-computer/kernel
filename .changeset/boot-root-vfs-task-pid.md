---
"@waffle-os/runtime": patch
---

Bind the booted PID 1 root's filesystem context to `taskPid = 1` on adoption commit so `RuntimeLocalListener` peer credentials, `/proc/self`, and POSIX lock ownership report PID 1 on initial boot and across `exec`, while keeping library-mode synthetic roots unbound.
