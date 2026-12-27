---
"@waffle-os/runtime": patch
---

Pass a graphics session to `runtime.boot()` to let PID 1 and its descendants open graphics connections. A foreign or revoked session leaves the runtime free to boot again.
