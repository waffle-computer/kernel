---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, `/proc/meminfo` reports 4 GiB of memory, as `sysinfo` does. It reported the size of the kernel's own memory, about 32 MiB, so programs that size their work by it had too little. Pages still run the core in TypeScript, and that one keeps reporting its own memory.
