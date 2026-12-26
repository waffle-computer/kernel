---
"@waffle-os/runtime": patch
---

`stat` counts only the parts of a file that are there. A file that was made long with `ftruncate`, or written far behind its end, reported blocks for its holes too, and so did a symbolic link for its text. `du` and tools that look for sparse files now see what they see on Linux.
