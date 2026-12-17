---
"@waffle-os/runtime": patch
---

The symlink-sizing property test reuses one filesystem for all of its cases, so its run time no longer depends on how quickly a loaded host can start a fresh filesystem for each case.
