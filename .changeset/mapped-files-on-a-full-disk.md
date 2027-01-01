---
"@waffle-os/runtime": patch
---

Changes in mapped files no longer keep everything else from being saved when the storage is nearly full. They are saved only as far as there is room, `sync()` and `fsync` report the rest with `ENOSPC`, and a deletion that makes room gets through.
