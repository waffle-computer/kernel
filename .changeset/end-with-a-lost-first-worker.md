---
"@waffle-os/runtime": patch
---

When the browser ends the Worker of a program with an adapter that is process number 1, the system ends, and `BootedSystem.result` says `init-exited`. The status is SIGKILL, unless the kernel had already recorded how the program ends. Before, `result` stayed open for good.
