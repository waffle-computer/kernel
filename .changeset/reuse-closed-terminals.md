---
"@waffle-os/runtime": patch
---

A page that reaches its terminal limit can close a terminal and immediately open another. Previously, the next open could fail with `ENOSPC` if another worker held the kernel lock during the close.
