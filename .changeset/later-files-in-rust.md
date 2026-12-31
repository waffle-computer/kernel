---
"@waffle-os/runtime": patch
---

When the page adds the files of installed programs or others to the tree, it looks at a path and then changes only what it has seen there, so a program that puts something else in its place in between keeps that.
