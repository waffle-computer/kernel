---
"@waffle-os/runtime": patch
---

Confirm every exit without waiting while the process owner still compares its clock with the filesystem kernel's, and keep the CPU time of a process killed meanwhile. The last stretch a killed process ran is charged at least as much as `/proc` showed for it while it was open. A `/proc` read that races the stop of a thread can still briefly show less than the read before it.
