---
"@waffle-os/runtime": patch
---

If a program starts during installation, aliases added during its first load now start with the same adapter. A package that requests background loading still loads when another name in the same `runtime.programs.preload()` call is unknown.
