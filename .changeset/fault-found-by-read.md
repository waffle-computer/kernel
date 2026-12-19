---
"@waffle-os/runtime": patch
---

A volume whose disk broke takes unsaved writes back as soon as any call finds it, also a read or the first call after the disk broke. Until now only a write that failed on the disk did that, and otherwise files showed changes that could never be saved.
