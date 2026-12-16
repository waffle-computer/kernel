---
"@waffle-os/runtime": patch
---

Keep WASI preopened directory descriptors non-close-on-exec on `F_SETFD(FD_CLOEXEC)` so unmodified POSIX login shells (such as `bash --login`) and descriptor-hygiene loops do not drop the root preopen across `execve`.
