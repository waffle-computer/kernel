---
"@waffle-os/runtime": patch
---

Resolve paths and the working directory in the command runner for Node, for programs that leave both to the kernel. A path follows its links as on Linux, so `..` behind a link is the directory above the one that the link leads to.
