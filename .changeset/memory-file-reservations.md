---
"@waffle-os/runtime": patch
---

Add anonymous memory files and file seals to the Rust kernel. Programs can reserve space in sparse files with `posix_fallocate`. If the call runs out of space, the file keeps its previous length.
