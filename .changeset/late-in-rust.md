---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, the page also looks after files and names that come later there. When the page has 1,024 files open already, a program that waits for a late file gets `EMFILE`.
