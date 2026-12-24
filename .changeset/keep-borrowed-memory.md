---
"@waffle-os/runtime": patch
---

A program that calls `vfork` keeps its memory when its child calls `fork` and is then killed. It went on with the changes of the forked process, or with the memory that it had at its start.
