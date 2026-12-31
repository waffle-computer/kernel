---
"@waffle-os/runtime": patch
---

`runtime.network().listenLocal()` works on the new kernel. It puts a Unix socket into the file tree, and a service of the page answers the programs that connect to it. It carries bytes. Files and pipes can't go through it yet.
