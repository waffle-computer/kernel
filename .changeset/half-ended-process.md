---
"@waffle-os/runtime": patch
---

When the call that ends a process is cut off, for example by a full stack, the kernel still finishes the end. The files of the process are closed, and its parent hears of it. The same holds for a process on its way to its next program.

A program with threads that calls `exec` goes on in another Worker when the one in which the next program was going to begin is lost first.
