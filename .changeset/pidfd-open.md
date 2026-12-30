---
"@waffle-os/runtime": patch
---

Programs can open a descriptor for a process with `runtime_proc.pidfd_open`. `poll` and `epoll` tell when that process has ended, so that a program without threads can wait for its children and for files at the same time.
