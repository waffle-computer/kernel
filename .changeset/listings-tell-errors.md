---
"@waffle-os/runtime": patch
---

`fd_readdir` fails with `EIO` when the disk can't be read in the middle of a directory. Before this, it returned the entries up to there, and that looked like the end of the directory. When the page lists a directory, each part is a step of its own, so other calls of the page get their turn in between.
