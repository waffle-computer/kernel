---
"@waffle-os/runtime": patch
---

`linkat` follows a link when it is asked to, so a program can give the file behind `/proc/self/fd/N` another name. Only the owner of a file may give it another name, or who may read and write it anyway, as on Linux. The kernel's core in Rust notes by which name a file was opened, and `/proc/self/fd/N` then says that one when the file has several, as on Linux. Pages still run the core in TypeScript, which says any of them.
