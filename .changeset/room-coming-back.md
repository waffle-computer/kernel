---
"@waffle-os/runtime": patch
---

With the Rust kernel, a write to a file in memory could fail with `ENOSPC` just after a deleted file was closed. The kernel now reclaims the deleted file's pages before refusing the write.
