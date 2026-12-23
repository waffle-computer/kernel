---
"@waffle-os/runtime": patch
---

Let Firefox free a page after a reload. An unfinished wait on shared memory kept every page a tab had shown in memory, about 60 MB each for the Waffle OS console.
