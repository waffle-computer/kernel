---
"@waffle-os/runtime": patch
---

A long read from a pipe or a stream socket copies the bytes once, straight into the program, when the program has one thread and shares its memory with nobody.
