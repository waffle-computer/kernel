---
"@waffle-os/runtime": patch
---

Inherit `commandGraphics` from booted PID 1 into children and descendants spawned under `runtime.boot(..., { graphics })` while preserving per-command `hostGraphics` isolation under synthetic library roots.
