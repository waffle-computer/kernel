---
"@waffle-os/runtime": patch
---

`CLOCK_MONOTONIC` no longer seems to go back when one thread or process hands a reading to another one. A reading could be up to some microseconds smaller than one that another Worker had made before it.
