---
"@waffle-os/runtime": patch
---

`access` with a mode or a flag that doesn't exist fails with `EINVAL`, as on Linux. It ignored what it didn't know.
