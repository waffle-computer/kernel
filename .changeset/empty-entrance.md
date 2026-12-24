---
"@waffle-os/runtime": patch
---

A Worker gives back the memory of a program that has ended. Before, it kept the whole memory of the last one until it started another program, and counted it as free.
