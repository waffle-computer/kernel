---
"@waffle-os/runtime": patch
---

A program that is ended in the middle of `fsync` or `sync` can no longer leave the disk Worker asleep. What other programs changed afterwards was then not saved until one of them asked for it.
