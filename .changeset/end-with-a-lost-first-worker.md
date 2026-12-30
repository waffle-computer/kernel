---
"@waffle-os/runtime": patch
---

When the browser ends the Worker of a program with an adapter that is process number 1, the system ends, and `BootedSystem.result` says `init-exited` with SIGKILL. It stayed open for good. A program that had already ended itself, by an exit, `abort()` or a fault, keeps that status when its Worker is gone right after that, instead of SIGKILL.
