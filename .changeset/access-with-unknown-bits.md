---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, `access` with a mode or a flag that doesn't exist fails with `EINVAL`, as on Linux. Pages still run the core in TypeScript, which ignores what it doesn't know.
