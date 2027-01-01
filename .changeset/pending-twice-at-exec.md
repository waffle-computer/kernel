---
"@waffle-os/runtime": patch
---

A signal that waits both for a process and for the thread that calls `exec` comes twice to the new program, as on Linux. Before, one of the two was lost.
