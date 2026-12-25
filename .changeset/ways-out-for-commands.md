---
"@waffle-os/runtime": patch
---

The option `networkEgress` of `run()` and `spawn()` works on the new kernel. The programs of the command reach other computers through its `connect`, and find names through its `resolve`. Other commands don't.
