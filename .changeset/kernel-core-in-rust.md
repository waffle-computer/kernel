---
"@waffle-os/runtime": patch
---

Repairs in the kernel, found while its core is written once more in Rust:

- A program can catch an error in the middle of a long `read` or `write`, such as the one of a full stack. Its next call no longer goes on in the file of the one that was cut off.
- A stack that is full just as a call ends no longer loses a wake. Before, whoever waited for what that call had done could sleep on.

A page's shared memory grows by 224 KiB, for tables of features to come.
