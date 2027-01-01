---
"@waffle-os/runtime": patch
---

A program with a JavaScript adapter hands a write of up to 4 MiB to the kernel at once. Two such programs that append records of up to 1 MiB to the same file no longer cut each other's records, as long as the page cache has room.
