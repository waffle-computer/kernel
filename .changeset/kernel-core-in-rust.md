---
"@waffle-os/runtime": patch
---

Repairs in the kernel:

- A program can catch an error in the middle of a long `read` or `write`, such as the one of a full stack. Its next call no longer goes on in the file of the one that was cut off.
- A stack that is full just as a call ends no longer loses a wake. Before, whoever waited for what that call had done could sleep on.
