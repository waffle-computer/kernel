---
"@waffle-os/runtime": patch
---

When a terminal signal flushes input, it now also discards pending echo. Output already available to the master stays readable.
