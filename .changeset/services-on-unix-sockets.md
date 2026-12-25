---
"@waffle-os/runtime": patch
---

`runtime.network()` works on the new kernel for one thing: `listenLocal()` puts a Unix socket into the file tree, and a service of the page answers the programs that connect to it. It carries bytes. Files and pipes can't go through it yet, and the other calls of `network()` still say that they aren't built.
