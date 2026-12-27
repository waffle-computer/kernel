---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, `readlink` without any room fails with `EINVAL`, and asking for the other side of a terminal that is no master fails with `EIO`, both as on Linux.
