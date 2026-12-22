---
"@waffle-os/runtime": patch
---

Count the last run of a process killed while the process owner still compares its clock with the filesystem kernel's, also when that kernel is then lost, and confirm every exit without waiting for the comparison.
