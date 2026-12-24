---
"@waffle-os/runtime": patch
"@waffle-os/relay": patch
---

A program that is prepared when it is built checks for a signal only where it can run on for long: in every loop, once on every circle of calls, and where a large tree of calls hangs under a function. All other functions are entered for free. A `memory.fill` or `memory.copy` of a large part of the memory now ends within a few milliseconds of a signal, where one of 1 GiB used to finish first.

Rebuild prepared programs with Wafflify revision 8 and `waffleHostInterface` 11. The runtime refuses the receipts of older preparations with `ENOEXEC`.
