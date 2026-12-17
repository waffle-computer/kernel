---
"@waffle-os/runtime": patch
---

Add `runtime_proc.prlimit`, which backs libc's `getrlimit`, `setrlimit` and `prlimit` for the calling process. `RLIMIT_NOFILE` starts at the descriptor table's 4096 and bounds new descriptors (`EMFILE`, and `EBADF` for `dup2` past it). `RLIMIT_NPROC` starts at 33 and bounds the process's own threads (`EAGAIN`). Every other resource reports `RLIM_INFINITY` and keeps what a program sets. Raising a hard limit is `EPERM`. Children start with their parent's limits, and `exec` keeps them.
