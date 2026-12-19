---
"@waffle-os/runtime": patch
---

A program that polls a terminal immediately after a blocked read, write or settings change now sees the updated readiness. Previously the call could return before the terminal published its changes.
