---
"@waffle-os/runtime": patch
---

`filesystem.remove()` and a recursive `unlink` of a folder take a tree away however deep it is, also with the kernel's core in Rust. There a tree of more than about 1,000 levels ended with `EMFILE` and stayed. Both have at most 33 directories open at a time now.

When a directory in the tree becomes a file while `filesystem.remove()` empties the tree, that goes too. The call failed with `ENOTDIR` before.
