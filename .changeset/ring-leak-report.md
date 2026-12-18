---
"@waffle-os/runtime": patch
---

The runtime no longer reports a leaked pipe ring reference when a process has exited and its pipe has already closed.
