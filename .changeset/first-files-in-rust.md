---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, that core also makes what a system begins with: the usual directories, `/dev`, `/proc` and the names of all programs. A page that can't start the core fails with a `VfsErrnoError`: `ENOMEM` when the browser has no memory for it, otherwise `EIO`, with the reason as its `cause`.
