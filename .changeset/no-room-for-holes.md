---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, `stat` counts only the parts of a file that are there, so `du` and tools that look for sparse files see what they see on Linux. Pages still run the core in TypeScript, which reports blocks for the holes of a file too, and for the text of a symbolic link.
