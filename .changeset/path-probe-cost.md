---
"@waffle-os/runtime": patch
---

Keep path lookups linear in the length of the path. A probe for a missing path now walks it once instead of once per component, and a recursive `mkdir` finds `/etc` once instead of once per new directory. Before, one crafted path could occupy the filesystem Worker for seconds.
