---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, everything that a page does below a folder of `filesystem.root()` is made there, with the locks of its open files. A page can have 1,024 files open below its folders then, and one more is `EMFILE`. A path has at most 4,095 bytes.
