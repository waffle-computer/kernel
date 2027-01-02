---
"@waffle-os/runtime": patch
---

Unmounting a `tmpfs` fails with `EBUSY` while a program has one of its files mapped, also after the program has closed the file.
