---
"@waffle-os/runtime": patch
---

Prewarm one expiring clean built-in preview1 main Worker spare after a private main process launches, and evict it ahead of competing Worker demand, `runtime.processes()`, `runtime.display()`, or OPFS I/O slot pressure.
