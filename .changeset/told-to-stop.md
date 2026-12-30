---
"@waffle-os/runtime": patch
---

A Worker that was told to stop gives the lock back in every place where it can still win it, and changes nothing.
