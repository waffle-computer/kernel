---
"@waffle-os/runtime": patch
---

Recover when a program's Worker cannot load its code. The start still fails, but the page now learns that the Worker ended, so later starts work and `dispose()` completes.
