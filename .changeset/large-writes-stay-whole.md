---
"@waffle-os/runtime": patch
---

A program with a JavaScript adapter can send up to 1 MiB to the kernel in one write. Concurrent appends of that size stay whole when the page cache has room and no program has mapped the file.
