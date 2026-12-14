---
"@waffle-os/runtime": patch
---

Wafflify can prepare supervised pthread commands that import the fork intrinsic. The loader checks both entry points and the guarded shared-memory initializer before instantiation. Live fork still requires a private command.
