---
"@waffle-os/runtime": patch
---

Concurrent calls from the page use less processor time while a Worker holds the kernel lock.
They share one wait and no longer wake each other while the lock is busy.
