---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, a program of the system image that is brought up to date stays one whole version when somebody renames, links or replaces its file at that moment. `open` with `truncate` and `file.truncate()` cut a long file completely, also while programs keep the file system busy. A path of more than 64 bytes is looked up as it was first read, and a small write whose list of buffers changes during the call fails with `EFAULT`. Pages still run the core in TypeScript.
