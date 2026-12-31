---
"@waffle-os/runtime": patch
---

A page that loads programs from a folder now requests their list before the Worker scripts. The kernel downloads alongside the programs. The page copies each file into memory while the browser computes its hash.
