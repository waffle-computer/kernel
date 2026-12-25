---
"@waffle-os/runtime": patch
---

A program that somebody brings along counts for the page's memory with all that it needs. The size of its memory is read right for every valid module, and its file counts while it is compiled. A file that is longer than any engine compiles, or than there is room for, fails with `ENOMEM` before it is read. Starting a program from a file copies it once less, and a program may have as many data segments as engines allow.
