---
"@waffle-os/runtime": patch
---

A program with threads that begins with more than 256 MiB of memory now starts, and may have the maximum that it declares, up to 3.75 GiB. Without room for that it gets its initial size, and without room for that either it does not start. All other programs with threads may have 256 MiB, as before. `admittedMaximumPages` takes only the initial and the declared size now, because the rule is the same with and without threads. A page with a memory budget now refuses a program before its memory is made, and not only afterwards. `fork` in a program with threads fails with `ENOMEM` when there is no room for a second memory, instead of a parent that is killed later; `posix_spawn` needs none. A program that begins with more than 256 MiB has to be prepared again with this version's tools.
