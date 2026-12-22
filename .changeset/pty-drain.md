---
"@waffle-os/runtime": patch
---

`tcdrain()` and `tcsetattr()` with `TCSADRAIN` or `TCSAFLUSH` return at once on a pseudo-terminal, as on Linux. They used to wait until the other end had read all output, so a shell such as Bash could not exit while nobody read its terminal. As on Linux, `tcsetattr()` still waits for another write to the same terminal that is blocked.
