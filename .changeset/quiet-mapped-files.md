---
"@waffle-os/runtime": patch
---

Opening many small files for the first time takes less CPU time. The disk worker skips unused rows when it checks for files mapped into memory.
