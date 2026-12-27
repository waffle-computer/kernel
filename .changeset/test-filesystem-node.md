---
"@waffle-os/runtime": patch
---

`createTestFilesystem()` now starts in Node in both memory and disk modes. Previously it threw `ReferenceError: reportError is not defined` before returning a filesystem.
