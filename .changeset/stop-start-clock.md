---
"@waffle-os/runtime": patch
---

When a runtime is disposed while its programs are being hashed, the kernel is being compiled or a script of it is on its way, no timer of that load goes on after `dispose()`. A module for programs with an adapter that is on its way then is no longer downloaded.
