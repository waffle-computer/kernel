---
"@waffle-os/runtime": patch
---

A page that loads programs from a folder now requests their list before the Worker scripts. With the Rust core, the kernel downloads alongside the programs. The page copies each file into memory while the browser computes its hash.
