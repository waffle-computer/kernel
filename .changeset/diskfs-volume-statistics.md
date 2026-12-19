---
"@waffle-os/runtime": patch
---

On persistent workspaces, `statfs`, `fstatfs`, `statvfs` and `fstatvfs` now report the Diskfs volume's block budget, free space and mount flags. Programs can check whether a mount is read-only. The counts include pending writes and cannot predict how much storage the browser will grant.
