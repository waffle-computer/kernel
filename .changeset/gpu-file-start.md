---
"@waffle-os/runtime": patch
---

An executable file that imports `runtime_gpu` now starts without a graphics session, as a registered program does, and `runtime_gpu.open` returns `-ENODEV`. Before, its launch failed with `ENOEXEC`. An image that starts after its session was revoked gets the same result.

The interrupt rewriter revision is now 55, so prepared programs must be prepared again.
