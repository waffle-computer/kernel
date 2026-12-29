---
"@waffle-os/runtime": patch
---

With the Rust core, a Worker uses the same kernel to look up, read and close a program. If the file for a child's pending FIFO open is gone, the parent gets a bad descriptor error.
