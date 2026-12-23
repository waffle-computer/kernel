---
"@waffle-os/runtime": patch
---

A program that is prepared when it is built checks for a signal only where it can run on for long: in every loop, once on every circle of calls, and where a large tree of calls hangs under a function. All other functions are entered for free. A `memory.fill` or `memory.copy` of a large part of the memory now ends within a few milliseconds of a signal, where one of 1 GiB used to finish first.

Programs have to be prepared again: the runtime refuses the receipts of the older preparation with `ENOEXEC`.
