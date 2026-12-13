---
"@waffle-os/runtime": patch
---

On Linux host directory mounts, guest `read` and `pread` can now read an open log while another process appends to it. Previously, repeated appends could cause `EIO` even when the requested bytes stayed unchanged.
