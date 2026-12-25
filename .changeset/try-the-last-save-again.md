---
"@waffle-os/runtime": patch
---

`dispose()` tries again when the disk refuses the last save, for up to `filesystem.shutdownTimeoutMs`. So a disk that is full or fails for a moment costs no file any more. With a disk that stays full, `dispose()` takes that long before it rejects. Its error now names the workspace.
