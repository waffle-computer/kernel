---
"@waffle-os/runtime": patch
---

`filesystem.remove()` and a recursive `unlink` of a folder take a tree away that has up to 16,384 levels, also with the kernel's core in Rust. There a tree of more than about 1,000 levels ended with `EMFILE` and stayed. Both have at most 33 directories open at a time now. With more levels both end with `ENOTEMPTY`, and what is left of the tree stays.

When a directory in the tree becomes a file while `filesystem.remove()` empties the tree, that goes too. The call failed with `ENOTDIR` before.
