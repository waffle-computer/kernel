---
"@waffle-os/runtime": patch
---

A program with the full 4 GiB of memory that runs a child of `fork` in its own place no longer finds bytes of that child when it makes its memory larger.
