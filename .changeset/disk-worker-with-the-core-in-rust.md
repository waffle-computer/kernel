---
"@waffle-os/runtime": patch
---

With the Rust core, the disk Worker now changes the kernel's tables in Rust too. When it is lost while a program holds the kernel's lock, the page takes over its unfinished work as soon as the lock is free.
