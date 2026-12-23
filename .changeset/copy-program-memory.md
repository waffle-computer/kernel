---
"@waffle-os/runtime": patch
---

A program can't change what it asks for while the kernel reads it: the kernel looks at each argument once and works on its own copy. An address outside the program's memory gives `EFAULT`, as Linux does, where some calls ended the program before.
