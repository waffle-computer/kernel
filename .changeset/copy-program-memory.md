---
"@waffle-os/runtime": patch
---

A program can't change what it asks for while the kernel reads it: the kernel looks at each argument once and works on its own copy. Many calls that ended the program when the place for their result was outside its memory now give `EFAULT`, as Linux does. These still end it: `accept4`, `recvmsg`, `recvfrom`, and `tty_ioctl` on a pseudoterminal.
