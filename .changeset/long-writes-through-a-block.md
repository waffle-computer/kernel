---
"@waffle-os/runtime": patch
---

In the Rust kernel, the bytes of a long write into an empty pipe or stream socket go into a block of their own while nobody has the lock, and the pipe takes that block. When there is none, they go over a place in between.
