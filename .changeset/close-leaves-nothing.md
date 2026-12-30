---
"@waffle-os/runtime": patch
---

A closed file watch is let go at once instead of staying in memory until the runtime ends. When a package fails to release what it has, the end of the runtime still stops every program load. A way out to the network that the kernel refuses gives its socket back.
