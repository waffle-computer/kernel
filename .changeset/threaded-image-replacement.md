---
"@waffle-os/runtime": patch
---

A WASI thread can now call `exec` to replace its process. The new program keeps the PID, starts with one main thread and inherits the descriptors and filesystem changes its siblings committed before stopping, including a terminal, `/dev/null` or synthetic `/etc` file one opened while the executable resolved.
