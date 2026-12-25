---
"@waffle-os/runtime": patch
---

Let a program fork when only memory that nobody uses any more is in the way, and let others run while a program waits for room in memory. A program whose first bytes can't be copied gives its memory back.
