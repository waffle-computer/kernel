---
"@waffle-os/runtime": patch
---

`msync` no longer fails with `EIO` when the disk can't read a page of another file that is saved at the same time in the same Worker.
