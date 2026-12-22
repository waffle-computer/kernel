---
"@waffle-os/runtime": patch
---

Confirm every exit without waiting while the process owner still compares its clock with the filesystem kernel's, and keep the CPU time of a process killed meanwhile. `/proc` never shows less CPU time after a kill than before it.
