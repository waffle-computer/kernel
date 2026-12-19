---
"@waffle-os/runtime": patch
---

A nonblocking read of an empty terminal with `VMIN` 0 and `VTIME` 0 returns 0, as on Linux. Before, it failed with `EAGAIN`, so a program that takes 0 for "nothing typed" saw an error.
