---
"@waffle-os/runtime": patch
---

The kernel's core in Rust now frees a deleted file itself when its last use ends, and also buries lost Workers itself. Neither needs TypeScript any more.
