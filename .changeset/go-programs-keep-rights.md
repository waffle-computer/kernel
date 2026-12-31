---
"@waffle-os/runtime": patch
---

`@waffle-os/runtime/tooling` has a Go SDK: `installGo` and `goBuildEnvironment` build Go programs with the official toolchain and four changed files of its standard library. Such a program sees the real mode of a file and keeps it, `os.Chmod` changes it, and `umask` counts. It takes its current folder from the kernel instead of `PWD`, and `link/../file` is the same file as on Linux.
