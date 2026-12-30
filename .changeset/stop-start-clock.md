---
"@waffle-os/runtime": patch
---

When a runtime is disposed while its programs are still being hashed or its core compiled, no timer of the start goes on after `dispose()`. A module for programs with an adapter that is on its way then is no longer downloaded.
