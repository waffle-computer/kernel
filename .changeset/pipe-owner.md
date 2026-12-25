---
"@waffle-os/runtime": patch
---

A pipe and a socket belong to the user that made them, as on Linux, also on the new kernel. Until now `fstat` said that they belong to root, so a program could take its own pipe for that of somebody else. A socket without a name has the mode 0777.
