---
"@waffle-os/runtime": patch
---

The first pipeline of a page takes less time and memory. A shell made one more instance of itself, with 8 MB of memory, for each program that still had to be compiled. If a program of the system can't be compiled for lack of memory, a process that a shell has forked for it is now killed, where `exec` returned an error before.
