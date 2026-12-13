---
"@waffle-os/runtime": patch
---

Enable `fork()` for single-threaded Preview 1 commands installed with Wafflify's continuation receipt. The parent receives the child PID and the child resumes with zero. Threaded commands, memory groups and graphics launches still return `ENOSYS`.
