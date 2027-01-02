---
"@waffle-os/runtime": patch
---

A program that imports `wasi.thread-spawn` twice is refused with `ENOEXEC`, as the documentation says and as `wafflify` does. Before, the kernel ran it.
