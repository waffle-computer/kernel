---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, that core also makes what the page adds to the tree later: the time zones, `/etc/machine-id` and the files for names, the console of a booted system, mounts, and the files of installed programs. The page looks at a path and then changes only what it has seen there, so a program that puts something else in its place in between keeps that.
