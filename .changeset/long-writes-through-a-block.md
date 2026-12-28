---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, a long write into an empty pipe or stream socket takes fewer steps. Its bytes go into a block of their own while nobody has the lock, and the pipe takes that block. When there is none, they go over the place in between as before. Pages still run the core in TypeScript, which does so already.
