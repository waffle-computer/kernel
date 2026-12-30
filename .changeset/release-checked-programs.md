---
"@waffle-os/runtime": patch
---

A stopped Worker host now releases its callbacks and spare fork buffer. When a Worker checks reused instances, it also lets go of comparison instances for programs it has forgotten.
