---
"@waffle-os/runtime": patch
---

`mmap` and `mremap` no longer say `ENOMEM` when the memory that they need is just being given back by several files that a program has unmapped. Before, the page waited for one of them only.
