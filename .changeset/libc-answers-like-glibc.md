---
"@waffle-os/runtime": patch
---

C programs built with Waffle libc behave more like the same programs on Linux. They read and write files through buffers of 4,096 bytes, keep the unread input of a pipe in `fflush`, take options in glibc's order, and start scripts without a `#!` line from `execvp`. `strftime` knows glibc's formats, and a rule in `TZ` can change the clock at any hour from -167 to 167. Programs can call `lockf` and the functions of `<err.h>`. `sysconf(_SC_ARG_MAX)` is the kernel's 2 MiB, and `<limits.h>` no longer defines `ARG_MAX`.
