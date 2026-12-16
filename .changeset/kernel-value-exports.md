---
"@waffle-os/runtime": patch
---

`@waffle-os/runtime` exports `RuntimeStartupStage` and `VfsErrorCode` as frozen values, so apps compare `stage === RuntimeStartupStage.Ready` or `error.code === VfsErrorCode.CorruptDisk` without copying the strings. A view that detaches with `term` and `gen` set to `undefined` now detaches the whole view, and a view that names a terminal copy it was never sent, or generation `0`, is revoked instead of ignored.
