---
"@waffle-os/runtime": patch
---

If the file for a child's pending FIFO open is gone, the parent gets a bad descriptor error.
