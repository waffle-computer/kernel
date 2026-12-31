---
"@waffle-os/runtime": patch
---

A long write into an empty pipe or stream socket keeps other programs waiting for less time, because its bytes are copied while nobody has the kernel's lock.
