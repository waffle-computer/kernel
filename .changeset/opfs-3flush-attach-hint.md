---
"@waffle-os/runtime": patch
---

Skip the redundant zero-block extent flush during OPFS fresh volume format (preserving the open-intent identity barrier) and issue a contained read-only OPFS root hint after attaching I/O worker ports.
