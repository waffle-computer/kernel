---
"@waffle-os/runtime": patch
---

A runtime without storage no longer takes a second to end when it ends in the moment in which its Worker for large files starts. The page ended that Worker while it could have the kernel's lock, and then waited for the lock in vain.
