---
"@waffle-os/runtime": patch
---

`tcdrain()` and `tcsetattr()` with `TCSADRAIN` or `TCSAFLUSH` no longer wait on a pseudo-terminal until the other end has read all output, as on Linux. A shell such as Bash could not exit while nobody read its terminal. As on Linux, `tcsetattr()` with either flag still waits for another write to the same terminal that is blocked.
