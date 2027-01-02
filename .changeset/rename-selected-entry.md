---
"@waffle-os/runtime": patch
---

Rooted folders now accept `ifVersion` on `rename` and recursive `unlink`. Pass the version of the selected file, folder or link to refuse the operation if a program has changed it.
