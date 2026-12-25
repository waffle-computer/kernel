---
"@waffle-os/runtime": patch
---

The program build accepts a program that leaves all its paths to the kernel. Such a program has no list of preopened folders and doesn't import `runtime_fs.getcwd` unless it calls `getcwd`.
