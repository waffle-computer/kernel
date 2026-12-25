---
"@waffle-os/runtime": patch
---

`dispose()` tries again when the disk refuses the last save, for up to `filesystem.shutdownTimeoutMs`. So a disk that is full or fails for a moment costs no file any more. With a disk that stays full, `dispose()` takes that long before it rejects. Its error now names the workspace.

With a `shutdownTimeoutMs` of 100 ms or less, `dispose()` no longer gives up a disk that is saving in many short steps.

When the browser has ended the Worker that writes the disk, `dispose()` and a start that is given up no longer wait for it for the whole `shutdownTimeoutMs`.
