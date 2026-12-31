---
"@waffle-os/runtime": patch
---

`stat` counts only the parts of a file that are there, so `du` and tools that look for sparse files see what they see on Linux. Before, it reported blocks for the holes of a file too, and for the text of a symbolic link.
