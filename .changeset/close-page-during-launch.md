---
"@waffle-os/runtime": patch
---

Let `runtime.dispose()` succeed while a program is still waiting for a free Worker slot. It used to reject and leave the program owned.
