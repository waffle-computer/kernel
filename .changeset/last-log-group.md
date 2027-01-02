---
"@waffle-os/runtime": patch
---

A volume that used up its last log number could report a successful save and lose it at the next start. Sync now returns `ENOSPC` once the numbers run out. You can still start the system and read saved files.
