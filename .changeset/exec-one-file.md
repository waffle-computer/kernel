---
"@waffle-os/runtime": patch
---

A program that starts is always the file that the kernel has checked. When somebody changed a link or replaced the file at that moment, the kernel could read another file than the one it had looked at. A start whose file is written to while it is read now fails with `ETXTBSY`.
