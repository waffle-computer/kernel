---
"@waffle-os/runtime": patch
---

`/proc/meminfo` reports 4 GiB of memory, as `sysinfo` does. It used to report the size of the kernel's own memory, about 32 MiB, so programs that size their work by it had too little.
