---
"@waffle-os/runtime": patch
---

Fix a spurious `ENOMEM` when two programs look up names in the same directory before the disk brings it back into memory.
