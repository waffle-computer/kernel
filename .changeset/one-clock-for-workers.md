---
"@waffle-os/runtime": patch
---

All programs of a page read one clock, also after the computer's clock was set or it slept. `CLOCK_MONOTONIC` doesn't go back from one program to the next, and `CLOCK_REALTIME` follows when somebody sets the clock.

The first `fork` of a program that the build has not prepared loads `wafflify.wasm`. When that file is missing, cut off or wrong, or doesn't arrive in 45 seconds, `fork` fails with `EIO`, `onError` hears the address and the status once, and the next `fork` tries again. When the Worker that checks large programs is missing, the error names its file.
