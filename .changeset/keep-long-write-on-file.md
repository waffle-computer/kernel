---
"@waffle-os/runtime": patch
---

The Rust kernel keeps a long write on the file it started with when another thread replaces the descriptor. If the list of buffers becomes empty before the first copy, the call returns `EFAULT`. A write that has already copied data returns the number of bytes written.
