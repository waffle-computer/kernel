---
"@waffle-os/runtime": patch
---

`ioctl(fd, FIONREAD)` on the write end of a pipe or FIFO now gives the bytes nobody has read yet, as on Linux. It always gave 0 before.
