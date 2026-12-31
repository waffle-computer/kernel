---
"@waffle-os/runtime": patch
---

In the kernel's core in Rust, a signal for a whole process group also reaches a child that one of its processes is making at that moment, as on Linux. Before, `fork` could finish after the signal had come, and its child went on without it: after Ctrl-C, or a `kill` of a pipeline, one command could stay behind and its parent waited forever. When such a signal ends the parent, `fork` makes no child any more. Pages still run the core in TypeScript, which stays as it was. In both cores, a program that is killed while it starts another one with `posix_spawn` ends there. Before, it could go on for a moment with the error `EAGAIN`, and print it.
