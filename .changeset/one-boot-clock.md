---
"@waffle-os/runtime": patch
---

Every process reads `CLOCK_MONOTONIC` from runtime boot, the same zero `/proc/uptime`, `btime` and process start times use. A guest started seconds after boot now reads seconds rather than milliseconds, readings exchanged between processes keep causal order, an absolute monotonic deadline set in one process fires at the same instant for another, and `ps` no longer prints a negative elapsed time.
