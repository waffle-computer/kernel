---
"@waffle-os/runtime": patch
---

A program that sleeps while it waits for terminal input keeps the CPU time its thread had used, and exits with status 1 when the filesystem kernel is lost, as an awake program does. Before, its thread clock started again from zero after a wake, and after a kernel loss it never ended. A wake also clears only the memory where starting the program may have left data.
