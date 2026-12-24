---
"@waffle-os/runtime": patch
---

Repairs in the kernel, found while its core is written once more in Rust:

- A program can catch an error in the middle of a long `read` or `write`, such as the one of a full stack. Its next call no longer goes on in the file of the one that was cut off.
- After a Worker has ended in the middle of a change, no other Worker remembers a name that the change had made and that is gone again.
- When several commands run at once, each one's output is handed over while a long write still goes on. Before, only the command that began last had that.

A page's shared memory grows by 224 KiB, for tables of features to come.
