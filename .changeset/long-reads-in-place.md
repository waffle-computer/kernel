---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, a long read from a pipe or a stream socket takes fewer steps. Its bytes go straight from the pipe into the program, and no longer 8 KiB at a time over a place in between. Pages still run the core in TypeScript, which does so already.
