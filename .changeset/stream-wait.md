---
"@waffle-os/runtime": patch
---

The Rust kernel can finish a long pipe or stream socket write without resuming the program at every wake. A socket read using `MSG_WAITALL` can do the same while waiting for more data.
