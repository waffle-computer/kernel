---
"@waffle-os/runtime": patch
---

A volume on a full site mounts again after a tab crashed, or was closed, while a program still had a deleted file open. Opening it has to save that the file is gone, and failed with `ENOSPC` when not a single block was free, so nothing on the volume could be deleted either.
