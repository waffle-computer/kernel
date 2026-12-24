---
"@waffle-os/runtime": patch
---

A program with threads that has broken the memory where a fork saves its stack ends when it forks. Until now a thread other than the first went on forking without end.
