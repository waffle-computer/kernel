---
"@waffle-os/runtime": patch
---

When the disk Worker is lost while a program holds the kernel's lock, the page takes over its unfinished work as soon as the lock is free.
