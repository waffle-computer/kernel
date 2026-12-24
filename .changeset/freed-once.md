---
"@waffle-os/runtime": patch
---

Free the memory of a terminal once when closing it ends the leader of its session at once. The kernel counted it as freed twice.
