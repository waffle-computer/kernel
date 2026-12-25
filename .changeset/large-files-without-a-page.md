---
"@waffle-os/runtime": patch
---

In Node and Bun too, the files of a runtime can have 512 MiB together. When shared memory runs low, the runtime starts one more thread, which keeps them. New files get the memory of deleted ones.
