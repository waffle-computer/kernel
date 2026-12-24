---
"@waffle-os/runtime": patch
---

Let a program that has computed for a while give way after 1 ms instead of 4 while a program that only needs a moment waits in the same Worker. A sleeping program now also goes on when its time comes, and not some milliseconds later.
