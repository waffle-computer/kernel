---
"@waffle-os/runtime": patch
---

Fork faster. A fork reads the parent's memory in unrolled 32-bit words to find the pages in use, and the child clears only the memory its data segments cover instead of everything below its initial size. A module whose data placement is not known in advance still has its whole initial memory cleared.
