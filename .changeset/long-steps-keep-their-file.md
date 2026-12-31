---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, a program of the system image that is brought up to date stays one whole version when somebody renames, links or replaces its file at that moment. `open` with `truncate` and `file.truncate()` cut a long file completely, also while programs keep the file system busy. A path of more than 64 bytes is looked up as it was first read, and a small write whose list of buffers changes during the call fails with `EFAULT`. A write of more than 8 KiB goes to the file that another thread or a signal handler puts at its descriptor meanwhile, instead of leaving the call to the TypeScript core. Growing a file on a full disk fails with `EBADF`, not `EINVAL`, when another thread has put a descriptor of `O_PATH` in its place by then. Pages still run the core in TypeScript.
