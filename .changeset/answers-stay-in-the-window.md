---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, `sysinfo`, `statfs` and `fstatfs` answer a program that runs in a Worker of its own. Before, the call said that it had worked, and what the program had in the place of the answer was still there. Pages still run the core in TypeScript, which was right.
