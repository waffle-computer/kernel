---
"@waffle-os/runtime": patch
---

Calls with arguments that can't be right answer as `docs/host-abi.md` and Linux say. Reading or writing no bytes at all is refused where more would be, `clock_nanosleep` refuses times and flags that don't exist, a file's time can't be a given one and the present one at once, and `prlimit` tells a process that isn't there from one that isn't yours.

`prlimit` keeps all 64 bits of a limit. Before, very large ones came back as 0 or as another number.
