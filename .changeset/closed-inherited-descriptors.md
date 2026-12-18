---
"@waffle-os/runtime": patch
---

`exec`, `fork` and `posix_spawn` no longer fail with `EBADF` when another thread closes or replaces a descriptor at the same time. The new program gets the files that were open when the kernel copied the table, each with its own close-on-exec flag.
