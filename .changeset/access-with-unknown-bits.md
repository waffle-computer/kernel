---
"@waffle-os/runtime": patch
---

`access` with a mode or a flag that doesn't exist fails with `EINVAL`, as on Linux. Before, the kernel ignored what it didn't know.
