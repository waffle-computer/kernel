---
"@waffle-os/runtime": patch
---

`dispose()` tries again when the disk refuses the last save, for up to `filesystem.shutdownTimeoutMs`. Until now one refusal at that moment lost what wasn't saved yet, also when there was room again a moment later. With a disk that stays full, `dispose()` takes that long before it rejects. A page that is hidden or left meanwhile still gives its workspace to other tabs at once. When the site's data is cleared meanwhile, `dispose()` stops trying and rejects. A flush that fails is final, as before. The error now names the workspace.

With a `shutdownTimeoutMs` of 100 ms or less, `dispose()` no longer gives up a disk that is saving in many short steps.

When the browser has ended the Worker that writes the disk, `dispose()` and a start that is given up no longer wait for it for the whole `shutdownTimeoutMs`.
